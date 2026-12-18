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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  AnalyticsGroupSnapshot,
  CostedTokens,
  DashboardHealth,
  HomeSnapshot,
  ProjectSnapshot,
  QuotaSnapshot,
  SessionSnapshot,
  SettingsSnapshot,
  UtcOffsetSpan,
} from "../src/contracts/dashboard.js";
import { DASHBOARD_CONTRACT_VERSION } from "../src/contracts/dashboard.js";
import type { CardId, RowId } from "../src/contracts/identity.js";
import type { TemporalProviderStatus } from "../src/contracts/temporal.js";
import type {
  UsageActivitySnapshot,
  UsageActivityWindowTotals,
  UsageImportedActivity,
  UsageImportHarness,
  UsageSnapshot,
} from "../src/contracts/usage.js";
import { USAGE_RANGE_KEYS } from "../src/contracts/usage.js";
import { utcOffsetTable } from "../src/gui/time-zone.js";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import { createSurface } from "../src/psychoscript/ui/surface.js";
import type { CacheObserverClassification } from "../src/shared/cache-observer.js";
import type {
  CacheObserverModelMismatch,
  CacheObserverRuntime,
} from "../src/shared/cache-observer-runtime.js";
import { A_THEME, createFakeTheme, themeAnswers } from "./helpers/psychoscript-theme.js";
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

/**
 * The Usage tab's own history: one account, one five-hour window with two
 * readings. The window's row key names a five-hour window, so its plot is read
 * per reading (`src/ui/usage-window-kind.ts:72-78`).
 */
const USAGE: UsageSnapshot = {
  generatedAtMs: 1_700_000_000_000,
  range: "current",
  timeZone: "UTC",
  span: { startMs: 1_699_000_000_000, endMs: 1_700_000_000_000 },
  accounts: [
    {
      accountKey: "openai" as CardId,
      providerId: "openai",
      providerLabel: "OpenAI",
      planLabel: "Plus",
      source: "opencode-poll",
      windows: [
        {
          rowId: "openai#window:five_hour" as RowId,
          label: "5h session",
          measurement: "provider-observed",
          axis: { startMs: 1_699_900_000_000, endMs: 1_700_000_000_000 },
          coverage: { observedMs: 100_000_000, sampleCount: 2 },
          points: [
            {
              startMs: 1_699_900_000_000,
              endMs: 1_699_940_000_000,
              remainingPercent: 80,
              sampleCount: 1,
              source: "opencode-poll",
            },
            {
              startMs: 1_699_960_000_000,
              endMs: 1_700_000_000_000,
              remainingPercent: 62,
              sampleCount: 1,
              source: "opencode-poll",
            },
          ],
          links: [{ kind: "observed" }],
          intervals: [
            {
              fromPoint: 0,
              toPoint: 1,
              startMs: 1_699_940_000_000,
              endMs: 1_699_960_000_000,
              previousRemainingPercent: 80,
              currentRemainingPercent: 62,
              link: "observed",
              burnPercentPoints: 18,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 18,
              activity: [],
            },
          ],
          totals: {
            observedBurnPercentPoints: 18,
            attributedBurnPercentPoints: 0,
            unattributedBurnPercentPoints: 18,
          },
          breakdown: [],
        },
      ],
    },
  ],
  models: [],
  imports: [],
};

/**
 * `USAGE` with its one window moved onto `axis`: two readings inside the span,
 * so the figure is drawn and its ticks can be read back from the SVG.
 */
function usageOnAxis(axis: { startMs: number; endMs: number }): Partial<UsageSnapshot> {
  const account = USAGE.accounts[0] as UsageSnapshot["accounts"][number];
  const window = account.windows[0] as UsageSnapshot["accounts"][number]["windows"][number];
  return {
    generatedAtMs: axis.endMs,
    span: { startMs: axis.startMs, endMs: axis.endMs },
    accounts: [
      {
        ...account,
        windows: [
          {
            ...window,
            axis,
            coverage: { observedMs: axis.endMs - axis.startMs, sampleCount: 2 },
            points: [
              {
                startMs: axis.startMs,
                endMs: axis.startMs,
                remainingPercent: 80,
                sampleCount: 1,
                source: "opencode-poll",
              },
              {
                startMs: axis.endMs,
                endMs: axis.endMs,
                remainingPercent: 60,
                sampleCount: 1,
                source: "opencode-poll",
              },
            ],
            links: [{ kind: "observed" }],
            intervals: [
              {
                fromPoint: 0,
                toPoint: 1,
                startMs: axis.startMs,
                endMs: axis.endMs,
                previousRemainingPercent: 80,
                currentRemainingPercent: 60,
                link: "observed",
                burnPercentPoints: 20,
                attributedBurnPercentPoints: 0,
                unattributedBurnPercentPoints: 20,
                activity: [],
              },
            ],
            totals: {
              observedBurnPercentPoints: 20,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 20,
            },
          },
        ],
      },
    ],
  };
}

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

/** The build literal the test window is stamped with, as Vite would define it. */
const WINDOW_BUILD = { version: "1.4.0", build: "a1b2c3d4e5f6" } as const;

/** The health answer a matching server sends. */
const HEALTH: DashboardHealth = {
  app: "opencode-quota-gui",
  contractVersion: DASHBOARD_CONTRACT_VERSION,
  ...WINDOW_BUILD,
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
  // The window's build literal, as the Psychoscript Vite build substitutes it.
  // It has to be in place before the panel's module reads the contracts module.
  vi.stubGlobal("__OPENCODE_QUOTA_BUILD_IDENTITY__", WINDOW_BUILD);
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
  vi.unstubAllGlobals();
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
    /** The session the window routes; nothing is routed when it is absent. */
    readonly routed?: string;
    /** `Sessions.List()`'s ids, in the order the host lists them. */
    readonly listed?: readonly string[];
    /** `Sessions.Open()`'s ids: the sessions of open tabs, which no reveal reads. */
    readonly opened?: readonly string[];
    readonly session?: Partial<SessionSnapshot>;
    /** The project the drilldown opens, merged over the matching fixture. */
    readonly project?: Partial<ProjectSnapshot>;
    /** The Usage tab's own history answer, merged over the matching fixture. */
    readonly usage?: Partial<UsageSnapshot>;
    /** The Usage tab's recorded activity, merged over the matching fixture. */
    readonly activity?: Partial<UsageActivitySnapshot>;
    /** `System.UtcOffset`: the fallback a payload without a table falls back to. */
    readonly windowOffset?: number;
    readonly quota?: Partial<QuotaSnapshot>;
    /** The server's health answer, merged over the matching fixture. */
    readonly health?: Partial<DashboardHealth>;
    /** The reconnect generation the window reports; 0 until a test moves it. */
    readonly reconnects?: () => number;
    /** The window's render-time clock; the quota answer's instant by default. */
    readonly clock?: { now(): number };
    /**
     * The host's chart services. A window given both draws its charts; one
     * given neither draws none, which is every other test's host.
     */
    readonly charts?: { readonly theme: unknown; readonly images: unknown };
    /**
     * Reads held open until `release()` is called, by method. A held read stays
     * in flight, which is how a test sees the stale mark between a reconnect
     * and the answer that clears it.
     */
    readonly held?: readonly string[];
    /**
     * The event connection as the host reports it: `undefined` before the first
     * value, `false` after a drop. Absent means the window is live, which is
     * the state every other case draws.
     */
    readonly connected?: () => boolean | undefined;
  } = {},
) {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const pending: Promise<unknown>[] = [];
  const held: { method: string; promise: Promise<unknown>; release(): void }[] = [];
  const heldMethods = new Set(options.held ?? []);
  const calls: { method: string; input: unknown }[] = [];
  const refused = new Set(options.failing ?? []);
  const refusedAfterAnswer = new Set(options.failingAfterFirstAnswer ?? []);
  const answered = new Set<string>();
  const panels: { panelId: string; sessionId?: string }[] = [];
  const settingsPages: string[] = [];
  const openedTabs: { sessionId: string; focus?: boolean }[] = [];
  const warnings: string[] = [];
  let redraws = 0;

  function answer(method: string, input: unknown): unknown {
    switch (method) {
      case "health":
        return { ...HEALTH, ...(options.health ?? {}) };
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
        return { ...PROJECT, ...(options.project ?? {}) };
      case "session":
        return { ...SESSION, ...(options.session ?? {}) };
      case "usage": {
        // The read is keyed by the tab's own range, and the payload echoes it;
        // a fixture that ignored the input would be another range's answer.
        const range = (input as { range?: UsageSnapshot["range"] } | undefined)?.range;
        return { ...USAGE, ...(options.usage ?? {}), ...(range === undefined ? {} : { range }) };
      }
      case "usageActivity": {
        const range = (input as { range?: UsageActivitySnapshot["range"] } | undefined)?.range;
        return {
          ...ACTIVITY,
          ...(options.activity ?? {}),
          ...(range === undefined ? {} : { range }),
        };
      }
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
      const outcome = refuse
        ? {
            ok: false as const,
            error: {
              kind: "rejected" as const,
              status: 500,
              message: "The server refused the request.",
            },
          }
        : { ok: true as const, data: answer(method, input) };
      if (heldMethods.has(method)) {
        let settle!: (value: unknown) => void;
        const promise = new Promise<unknown>((resolve) => {
          settle = resolve;
        });
        held.push({
          method,
          promise,
          release() {
            pending.push(promise);
            settle(outcome);
          },
        });
        return promise;
      }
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
      connected: options.connected ?? (() => true),
      reconnectEpoch: options.reconnects ?? (() => 0),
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
      OpenSettings: (pageId: string) => {
        settingsPages.push(pageId);
      },
    },
    tabs: {
      Open: (options: { sessionId: string; focus?: boolean }) => {
        openedTabs.push(options);
      },
    },
    sessions: {
      Get: () => null,
      List: () => (options.listed ?? []).map((id) => ({ id })),
      Open: () => (options.opened ?? []).map((id) => ({ id })),
      Routed: () => (options.routed === undefined ? null : { id: options.routed }),
    },
    // The zone seam: a fixture that carries no offset table is formatted with the
    // window's own offset, which is what `System.UtcOffset` supplies in production.
    windowOffset: () => options.windowOffset ?? 0,
    ...(options.charts === undefined
      ? {}
      : { theme: options.charts.theme, images: options.charts.images }),
    // The strip's render-time clock: 1.4.0 read `Date.now()` on every render, and
    // the harness starts that clock at the fixture's own quota instant so every
    // other test's countdown stays what the payload describes. `clock` moves it.
    clock: options.clock ?? { now: () => QUOTA.generatedAtMs },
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
    /** Every settings page the surface asked the host to open. */
    settingsPages(): string[] {
      return [...settingsPages];
    },
    /** Every session tab the surface opened, with the focus it asked for. */
    openedTabs(): { sessionId: string; focus?: boolean }[] {
      return [...openedTabs];
    },
    /** Every line the surface asked the plugin console to record. */
    warnings(): string[] {
      return [...warnings];
    },
    /** Holds every later read of `method` open until `release` is called. */
    hold(method: string): void {
      heldMethods.add(method);
    },
    /** Releases the held reads of `method` (or all of them) with their answers. */
    release(method?: string): void {
      for (const entry of [...held]) {
        if (method !== undefined && entry.method !== method) continue;
        held.splice(held.indexOf(entry), 1);
        entry.release();
      }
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

/** Every region's accessible name in a tree, in draw order. */
function regionsOf(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) regionsOf(child, found);
    return found;
  }
  if (!isNode(node)) return found;
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null) continue;
    if ((arg as { role?: unknown }).role !== "region") continue;
    const label = (arg as { label?: unknown }).label;
    if (typeof label === "string") found.push(label);
  }
  for (const arg of node.args) regionsOf(arg, found);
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

/**
 * One press on the panel's own navigation, in the words of the row it presses.
 *
 * The four routes below are the ones the topbar's section icons and the two peer
 * rows open (`src/psychoscript/ui/panel.ts`), so a test that walks the panel
 * walks it the way a reader does — and a test that changes what those presses
 * open changes the route it asserts here.
 */
function showTab(
  harness: ReturnType<typeof createHarness>,
  tab: "quota" | "usage" | "analytics" | "models",
): void {
  if (tab === "quota") harness.surface.router.open({ name: "quota" });
  if (tab === "analytics") harness.surface.router.open({ name: "analytics" });
  if (tab === "models") harness.surface.router.open({ name: "models" });
  // The Usage row carries the usage range the tab already had, and `current`
  // when the route was not the Usage one — 1.4.0's own href
  // (`74e8fcfd:src/ui/components/analytics-tabs.tsx:88-91`).
  if (tab === "usage") {
    harness.surface.router.open({ name: "usage", usageRange: harness.surface.router.usageRange() });
  }
}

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
    showTab(harness, "quota");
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
    showTab(harness, "analytics");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const analytics = harness.view.versionOf("panel-analytics");
    harness.tokens.invalidate({ topic: "sessions.changed", at: 2 });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.view.versionOf("panel-analytics")).not.toBe(analytics);
  });

  it("covers the answers the drawn route draws, and no other place's", () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    const reads = harness.surface.reads;

    // The session route draws the session's own answer and the activity read
    // its page ends with.
    harness.surface.router.open({ name: "session", sessionId: "ses_root", projectId: "proj_1" });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const session = panelVersion(harness.surface, false);
    expect(session).toContain(reads.session("ses_root").version());
    expect(session).toContain(reads.usageActivity.version());
    // No grouped answer is drawn there, so none is in the version.
    expect(session).not.toContain(reads.groups("provider").version());

    // Models draws its ranking and nothing of the drilldown's.
    showTab(harness, "models");
    const models = panelVersion(harness.surface, false);
    expect(models).toContain(reads.groups("model").version());
    expect(models).not.toContain(reads.usageActivity.version());

    // Analytics at its first level draws the grouped answer instead.
    showTab(harness, "analytics");
    const analytics = panelVersion(harness.surface, false);
    expect(analytics).toContain(reads.groups("provider").version());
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
  showTab(harness, "quota");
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
      showTab(harness, "quota");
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
    showTab(harness, "quota");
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
    showTab(harness, "quota");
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
    showTab(harness, "quota");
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
    showTab(harness, "quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    expect(texts).toContain("Polled 14/11/2023, 23:13 · 2 enabled providers");
  });

  it("labels a usage bucket as v1.4.0's chart did, in the payload's zone", async () => {
    // The project level still draws the home answer's usage table; the Usage tab
    // now draws the stored quota history instead (`74e8fcfd:src/ui/views/project.tsx:58-64`).
    const harness = createHarness(
      { projects: [PROJECT_ACTIVITY] },
      {},
      { project: { usage: usageWithTable() } },
    );
    showTab(harness, "analytics");
    press(await renderPanelSettled(harness), "Open this project");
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
    showTab(harness, "quota");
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
      { projects: [PROJECT_ACTIVITY] },
      {},
      {
        windowOffset: 7200,
        project: { usage: { ...usageWithTable(), utcOffsets: undefined } },
      },
    );
    showTab(harness, "analytics");
    press(await renderPanelSettled(harness), "Open this project");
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

  it("draws none of those rows itself, so the page owns every id", async () => {
    // Visibility and display lived on the settings page and nowhere else in
    // 1.4.0 (`74e8fcfd:src/ui/views/settings.tsx:361-410`); the panel's own
    // Visibility tab is gone, and with it the second set of row ids.
    const harness = createHarness();
    for (const tab of ["quota", "usage", "analytics", "models"] as const) {
      showTab(harness, tab);
      renderPanel(harness.surface, harness.view, PANEL_PROPS);
      await harness.settleReads();
      renderPanel(harness.surface, harness.view, PANEL_PROPS);
    }
    expect(hostUi.recordedSettingsRowIds()).toEqual([]);

    // The page draws every entry's row, and no row is drawn twice.
    const rendered = new Set<string>();
    renderSettingsPage(harness.surface, harness.view);
    await harness.settleReads();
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

/* The panel's navigation ---------------------------------------------------- */

/** The props an `ui.iconButton` drew with. */
interface IconButtonProps {
  readonly label?: string;
  readonly pressed?: boolean;
  readonly onPress?: () => void;
}

function iconButtonProps(node: FakeNode): IconButtonProps {
  return node.args[0] as IconButtonProps;
}

/** The props a `ui.segmented` drew with: its items, its pick and its name. */
interface SegmentedProps {
  readonly key?: string;
  readonly label?: string;
  readonly value?: string;
  readonly items?: { readonly id: string; readonly label: string }[];
  readonly onChange?: (event: { value?: string }) => void;
}

function segmentedProps(node: FakeNode): SegmentedProps {
  return node.args[0] as SegmentedProps;
}

/** The segmented control with a key, from a rendered tree. */
function controlOf(tree: unknown, key: string): SegmentedProps {
  const node = nodesOf(tree, "segmented").find(
    (candidate) => segmentedProps(candidate).key === key,
  );
  if (node === undefined) throw new Error(`no segmented control keyed "${key}" in the tree`);
  return segmentedProps(node);
}

/** Picks one item of a segmented control, as a press on it does. */
function pick(tree: unknown, key: string, value: string): void {
  controlOf(tree, key).onChange?.({ value });
}

/** Presses the icon button whose accessible name is `label`. */
function pressIcon(tree: unknown, label: string): void {
  const node = nodesOf(tree, "iconButton").find(
    (candidate) => iconButtonProps(candidate).label === label,
  );
  if (node === undefined) throw new Error(`no icon button named "${label}"`);
  iconButtonProps(node).onPress?.();
}

/** Whether a tree draws a control keyed `key`. */
function hasControl(tree: unknown, key: string): boolean {
  return nodesOf(tree, "segmented").some((node) => segmentedProps(node).key === key);
}

describe("the panel's navigation", () => {
  it("puts the two section icons and the section's peer row in 1.4.0's order", async () => {
    const harness = createHarness();
    const tree = await renderPanelSettled(harness);

    // The topbar's brand nav: Quota, then Analytics (`74e8fcfd:src/native/panel.tsx:228-269`).
    const icons = nodesOf(tree, "iconButton").map(iconButtonProps);
    expect(icons.map((icon) => icon.label)).toEqual(["Quota", "Analytics"]);
    // 1.4.0 marked the section a route is in on the button itself: `aria-current`
    // for Quota (`:236`), `data-section-active` for the analytics group
    // (`:251`). Contract 1.21 carries that as a button's `pressed` state.
    expect(icons[0]?.pressed).toBe(true);
    expect(icons[1]?.pressed).toBe(false);

    // The Quota group's own peers, named as 1.4.0's `<nav>` was
    // (`74e8fcfd:src/ui/components/analytics-tabs.tsx:80`).
    const quotaTabs = controlOf(tree, "quota-tabs");
    expect(quotaTabs.label).toBe("Quota views");
    expect(quotaTabs.items?.map((item) => item.label)).toEqual(["Quota", "Usage"]);
    expect(quotaTabs.value).toBe("quota");
    expect(hasControl(tree, "analytics-tabs")).toBe(false);
  });

  it("switches groups from an icon, and shows that group's peer row", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    const quota = await renderPanelSettled(harness);

    pressIcon(quota, "Analytics");
    expect(harness.surface.router.route()).toEqual({ name: "analytics" });
    const analytics = await renderPanelSettled(harness);

    const icons = nodesOf(analytics, "iconButton").map(iconButtonProps);
    expect(icons[0]?.pressed).toBe(false);
    expect(icons[1]?.pressed).toBe(true);
    // 1.4.0's Analytics row, in its own words and order
    // (`74e8fcfd:src/ui/components/analytics-tabs.tsx:40-66`).
    const analyticsTabs = controlOf(analytics, "analytics-tabs");
    expect(analyticsTabs.label).toBe("Analytics views");
    expect(analyticsTabs.items?.map((item) => item.label)).toEqual(["Analytics", "Models"]);
    expect(analyticsTabs.value).toBe("analytics");
    expect(hasControl(analytics, "quota-tabs")).toBe(false);

    // And back, from the group's own first icon: Quota is one press away.
    pressIcon(analytics, "Quota");
    expect(harness.surface.router.route()).toEqual({ name: "quota" });
  });

  it("switches the peer row's routes, and keeps the Usage range on its own route", async () => {
    const harness = createHarness();
    const quota = await renderPanelSettled(harness);

    pick(quota, "quota-tabs", "usage");
    // `/usage` without a range read `current` (`74e8fcfd:src/ui/routing.ts:106`).
    expect(harness.surface.router.route()).toEqual({ name: "usage", usageRange: "current" });
    const usage = await renderPanelSettled(harness);
    expect(controlOf(usage, "quota-tabs").value).toBe("usage");

    // The Usage range belongs to that route and no other: off it, 1.4.0's own
    // Usage href fell back to `current`
    // (`74e8fcfd:src/ui/components/analytics-tabs.tsx:88-91`), so leaving the
    // tab and coming back opens it at the start of its own vocabulary again.
    harness.surface.router.setUsageRange("30d");
    expect(harness.surface.router.usageRange()).toBe("30d");
    const remembered = await renderPanelSettled(harness);
    pick(remembered, "quota-tabs", "quota");
    expect(harness.surface.router.route()).toEqual({ name: "quota" });
    expect(harness.surface.router.usageRange()).toBe("current");
    const back = await renderPanelSettled(harness);
    pick(back, "quota-tabs", "usage");
    expect(harness.surface.router.route()).toEqual({ name: "usage", usageRange: "current" });

    // The Analytics row opens its own two, and says which one it is on.
    showTab(harness, "analytics");
    const row = await renderPanelSettled(harness);
    pick(row, "analytics-tabs", "models");
    expect(harness.surface.router.route()).toEqual({ name: "models" });
    const models = await renderPanelSettled(harness);
    expect(controlOf(models, "analytics-tabs").value).toBe("models");
  });

  it("draws the Analytics range only where it scopes the route", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    // Quota is not range-scoped and Usage carries its own vocabulary in that
    // place, so neither draws the Analytics selector
    // (`74e8fcfd:src/ui/routing.ts:235-237`).
    expect(hasControl(await renderPanelSettled(harness), "range")).toBe(false);
    showTab(harness, "usage");
    expect(hasControl(await renderPanelSettled(harness), "range")).toBe(false);

    showTab(harness, "analytics");
    const analytics = await renderPanelSettled(harness);
    const range = controlOf(analytics, "range");
    // 1.4.0 named the control "Time range" (`74e8fcfd:src/native/panel.tsx:359`).
    expect(range.label).toBe("Time range");
    // Its four labels are 1.4.0's own `RANGE_LABELS`
    // (`74e8fcfd:src/ui/format.ts:315-320`): the day range reads `24h`.
    expect(range.items?.map((item) => item.label)).toEqual([
      "24h",
      "7 days",
      "30 days",
      "Lifetime",
    ]);
    expect(range.value).toBe("7d");
    pick(analytics, "range", "30d");
    expect(harness.surface.router.range()).toBe("30d");

    // And the project level keeps it, as `routeUsesRange` did for `project`.
    harness.surface.router.open({ name: "project", projectId: "proj_1" });
    const project = await renderPanelSettled(harness);
    expect(controlOf(project, "range").value).toBe("30d");
  });

  it("opens the settings page from the topbar, as the gear did", async () => {
    const harness = createHarness();
    const tree = await renderPanelSettled(harness);
    // 1.4.0's gear called the host's own `onOpenSettings`
    // (`74e8fcfd:src/native/panel.tsx:283-291`), which opened the settings page
    // the plugin registered (`74e8fcfd:src/native/gui.tsx:95`).
    const settingsButton = nodesOf(tree, "button").find(
      (node) => (node.args[0] as { text?: string }).text === "Settings",
    );
    expect(settingsButton).toBeDefined();
    (settingsButton?.args[0] as { onPress: () => void }).onPress();
    expect(harness.settingsPages()).toEqual(["opencode-quota-gui"]);
    // Not a route: the panel stays where it was.
    expect(harness.surface.router.route()).toEqual({ name: "quota" });
  });

  it("reaches neither detail page, and draws no page for them", async () => {
    // Every door the panel has, from every place it can stand: the two section
    // icons and both peer rows.
    const opened = new Set<string>();
    for (const tab of ["quota", "usage", "analytics", "models"] as const) {
      const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
      showTab(harness, tab);
      const tree = await renderPanelSettled(harness);
      for (const icon of nodesOf(tree, "iconButton").map(iconButtonProps)) {
        if (icon.label === "Quota") opened.add("quota");
        if (icon.label === "Analytics") opened.add("analytics");
      }
      // The two peer rows are the doors that name a route; the range, dimension
      // and order controls beside them pick a value, not a place.
      for (const key of ["quota-tabs", "analytics-tabs"]) {
        if (!hasControl(tree, key)) continue;
        for (const item of controlOf(tree, key).items ?? []) opened.add(item.id);
      }
    }
    // The routes those doors open are the panel's own four; the project and the
    // session are the drilldown's, and neither detail page is a door's.
    expect([...opened].sort()).toEqual(["analytics", "models", "quota", "usage"]);

    // A detail route draws the frame and no page: nothing invented stands in for
    // the view W5 brings.
    const harness = createHarness();
    harness.surface.router.open({ name: "provider", identity: { kind: "known", id: "anthropic" } });
    const detail = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(nodesOf(detail, "virtualList")).toEqual([]);
    expect(nodesOf(detail, "loader")).toEqual([]);
    expect(textsOf(detail)).toEqual(["Quota & Usage"]);
  });
});

/* The Usage tab's body ------------------------------------------------------- */

/**
 * The host's `Images`, with the live count the chart registry promises to bound.
 *
 * A chart figure is decoded once per payload and freed when nothing draws it, so
 * the count this service has handed out minus the count it was told to release is
 * the images the window is holding right now. A card that left the frame without
 * giving its figure back shows up here as one too many.
 */
function countingImages() {
  let next = 0;
  const documents: string[] = [];
  const order: string[] = [];
  const created: { id: number }[] = [];
  const released: { id: number }[] = [];
  return {
    service: {
      FromSvg(svg: string): { id: number } {
        next += 1;
        const image = { id: next };
        documents.push(svg);
        order.push("FromSvg");
        created.push(image);
        return image;
      },
      Release(image: unknown): void {
        order.push("Release");
        released.push(image as { id: number });
      },
    },
    created,
    released,
    documents,
    order,
    live: () => created.length - released.length,
  };
}

/** The Usage fixture's one window row: the same key both of the tab's reads use. */
const FIVE_HOUR_ROW = "openai#window:five_hour" as RowId;

/**
 * The recorded activity one interval of the Usage fixture's window holds, in the
 * shape the enrichment answers with. The interval's bounds are the plotted
 * interval's own, so `recordedTotals` accepts it without a retained payload
 * (`src/psychoscript/ui/usage-cards.ts:296-335`).
 */
function recordedInterval(total: number): UsageActivityWindowTotals {
  return {
    rowId: FIVE_HOUR_ROW,
    intervals: [
      {
        index: 0,
        startMs: 1_699_940_000_000,
        endMs: 1_699_960_000_000,
        tokens: tokens(total, 0.2),
        stepCount: 2,
        incomplete: false,
      },
    ],
  };
}

/** The enrichment answer for the fixture card, with one window's totals. */
function recordedActivity(total: number): Partial<UsageActivitySnapshot> {
  return {
    accounts: [{ ...ACTIVITY.accounts[0], windows: [recordedInterval(total)] }],
  };
}

/**
 * The quota answer the runway tests date against: one OpenAI five-hour row whose
 * `lasts_past_reset` projection ends at `resetAtMs`.
 */
function runwayQuota(
  resetAtMs: number,
  utcOffsets: readonly UtcOffsetSpan[],
): Partial<QuotaSnapshot> {
  return {
    timeZone: "Europe/London",
    utcOffsets,
    providers: {
      cards: [
        {
          cardId: "openai",
          providerId: "openai",
          providerLabel: "OpenAI",
          labelSource: "provider",
          rows: [
            {
              rowId: FIVE_HOUR_ROW,
              label: "5h limit",
              kind: "percent",
              resultType: "quota",
              percentRemaining: 70,
              resetAtIso: new Date(resetAtMs).toISOString(),
              runway: { kind: "lasts_past_reset", projectedRemainingPercent: 10 },
            },
          ],
          errors: [],
        },
      ],
      enabledProviders: "auto",
      polledAtMs: resetAtMs,
    },
  };
}

/** One harness's imported section, in the shape `usage-imported` drew. */
function importedSection(harness: UsageImportHarness, total: number): UsageImportedActivity {
  return {
    harness,
    span: { startMs: 1_699_000_000_000, endMs: 1_700_000_000_000 },
    models: [],
    totals: tokens(total, 0.1),
    stepCount: 1,
    incomplete: false,
  };
}

/** The chart surface's props: the handlers this test file drives. */
function chartSurfaceOf(tree: unknown): Record<string, unknown> {
  const surface = nodesOf(tree, "surface")[0];
  if (surface === undefined) throw new Error("no chart surface in the rendered tree");
  return surface.args[0] as Record<string, unknown>;
}

/** The Usage legend, word for word (`74e8fcfd:src/ui/views/usage.tsx:13-24`). */
const USAGE_LEGEND = [
  "Monitored usage is the consumption observed within the displayed period.",
  "Tokens and cost are recorded provider activity; API-equivalent cost is not the charge.",
  "Dots mark each step's latest reading — one per five-hour session, week or month on a long window — the tooltip names a monitoring gap, amber dashes project runway, green marks a reset.",
];

describe("the Usage tab's cards", () => {
  it("draws one account card with 1.4.0's identity, window and legend", async () => {
    const harness = createHarness();
    showTab(harness, "usage");
    const tree = await renderPanelSettled(harness);
    const texts = textsOf(tree);

    // The tab's own section, the account's card, then the window's named
    // section (`74e8fcfd:src/ui/views/usage.tsx:78-125`,
    // `74e8fcfd:src/ui/components/usage-window-chart.tsx:420-430`).
    expect(regionsOf(tree)).toEqual(["Usage", "OpenAI", "5h session"]);
    // The identity line, its plan tail, and the window's own header: the name,
    // then the latest balance (`74e8fcfd:src/ui/components/usage-window-chart.tsx:420-460`).
    const order = ["OpenAI", "· Plus", "5h session", "62% remaining", "Monitored 18% usage"];
    const positions = order.map((text) => texts.indexOf(text));
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);

    // 1.4.0 kept the `·` out of the accessible name (`aria-hidden` in
    // `CardAccountMeta`); contract 1.21 has no hidden-text flag, so the text's
    // `label` is the plan alone.
    const plan = nodesOf(tree, "text").find((node) => node.args[0] === "· Plus");
    expect((plan?.args[2] as { label?: string } | undefined)?.label).toBe("Plus");

    // The one legend below every card, never one per card.
    for (const sentence of USAGE_LEGEND)
      expect(texts.filter((text) => text === sentence)).toHaveLength(1);
    // The card's model breakdown is 1.4.0's `<details>`, closed until pressed
    // (`74e8fcfd:src/ui/components/usage-account.tsx:209-247`).
    expect(texts.filter((text) => text === "Usage breakdown")).toHaveLength(1);
    expect(texts).not.toContain("gpt-5");
    press(tree, "Usage breakdown");
    const open = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(open)).toContain("gpt-5");
    press(open, "Usage breakdown");
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).not.toContain("gpt-5");
    // And the empty states the account keeps out of the way.
    expect(texts).not.toContain(
      "No usage history has been collected yet. Open Quota and let the existing provider poll record observations.",
    );
    expect(texts).not.toContain("No quota windows have been observed for this account yet.");
    expect(texts).not.toContain(
      "Usage history could not be read. Existing observations are unavailable until the history database is readable again.",
    );
  });

  it("draws the Usage range selector in 1.4.0's words, order and default", async () => {
    const harness = createHarness();
    showTab(harness, "usage");
    const tree = await renderPanelSettled(harness);

    const range = controlOf(tree, "usage-range");
    // 1.4.0 named it "Usage range" and drew it on that route alone
    // (`74e8fcfd:src/native/panel.tsx:336-355`).
    expect(range.label).toBe("Usage range");
    expect(range.items?.map((item) => item.id)).toEqual([...USAGE_RANGE_KEYS]);
    expect(range.items?.map((item) => item.label)).toEqual([
      "Current",
      "24h",
      "7d",
      "30d",
      "Lifetime",
    ]);
    // `/usage` without a range read `current` (`74e8fcfd:src/ui/routing.ts:105-107`).
    expect(range.value).toBe("current");

    pick(tree, "usage-range", "30d");
    expect(harness.surface.router.usageRange()).toBe("30d");
    const reranged = await renderPanelSettled(harness);
    expect(controlOf(reranged, "usage-range").value).toBe("30d");
    // The tab's two reads, over the range it names, and nothing the Analytics
    // range scopes (`74e8fcfd:src/ui/routes.tsx:486-495`, `:572-581`).
    expect(harness.requests()).toContain('usage:{"range":"30d"}');
    expect(harness.countOf("home")).toBe(1);
    expect(harness.countOf("groups")).toBe(0);

    // Off the tab neither selector stands in for the other.
    showTab(harness, "quota");
    const quota = await renderPanelSettled(harness);
    expect(hasControl(quota, "usage-range")).toBe(false);
    expect(hasControl(quota, "range")).toBe(false);
    showTab(harness, "analytics");
    const analytics = await renderPanelSettled(harness);
    expect(hasControl(analytics, "usage-range")).toBe(false);
    expect(controlOf(analytics, "range").label).toBe("Time range");
  });

  it("dates the Usage axis in the server's zone, not the window's", async () => {
    // The payload's table is the server's zone; the window runs two hours ahead
    // of UTC, so a tick at either value says which side the date came from.
    const serverZone = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: serverZone.service },
        windowOffset: 7200,
        usage: { utcOffsets: AHEAD_ONE_HOUR },
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    // The fixture's axis runs 18:26:40Z–22:13:20Z on 13–14 November 2023. An
    // hour ahead reads 19:26 at the start and 23:13 at the end; the window's own
    // two hours would read 20:26 and 00:13 (`74e8fcfd:src/ui/views/usage.tsx:98`).
    expect(serverZone.documents[0]).toContain("19:26");
    expect(serverZone.documents[0]).toContain("23:13");
    expect(serverZone.documents[0]).not.toContain("20:26");
    expect(serverZone.documents[0]).not.toContain("00:13");

    // A server older than the field has no table to offer, and the card keeps
    // drawing in the window's own offset, exactly as it did before it existed.
    const older = countingImages();
    const olderHarness = createHarness(
      {},
      {},
      {
        charts: { theme, images: older.service },
        windowOffset: 7200,
        usage: { utcOffsets: undefined },
      },
    );
    showTab(olderHarness, "usage");
    await renderPanelSettled(olderHarness);
    expect(older.documents[0]).toContain("20:26");
    expect(older.documents[0]).toContain("00:13");
  });

  it("reports a Usage payload with no table once, and keeps the window's own offset", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        windowOffset: 7200,
        usage: { utcOffsets: undefined },
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);
    // Three frames: one report, because a server that never sends a table is one
    // fact (`src/psychoscript/ui/surface.ts:343-356`).
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // The axis still reads in the window's own two-hour offset...
    expect(images.documents[0]).toContain("20:26");
    expect(images.documents[0]).toContain("00:13");
    // ...and the missing field is reported once, as every other payload's is.
    expect(harness.warnings()).toHaveLength(1);
    expect(harness.warnings()[0]).toContain("no zone offsets");
  });

  it("dates a runway end past the usage table in the quota answer's own zone", async () => {
    // The reviewer's case: the projection ends 2026-04-10T23:30Z, which BST reads
    // as 11 April. The usage table stops two days past its 10 March axis, so it
    // can only clamp to GMT there; the quota answer's table dates the reset the
    // projection ends at, and both name the same server zone.
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const axis = { startMs: Date.UTC(2026, 2, 10, 7, 0), endMs: Date.UTC(2026, 2, 10, 12, 0) };
    const resetAtMs = Date.UTC(2026, 3, 10, 23, 30);
    const quotaFixture = runwayQuota(
      resetAtMs,
      utcOffsetTable([axis.endMs, resetAtMs], "Europe/London"),
    );
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        usage: {
          ...usageOnAxis(axis),
          timeZone: "Europe/London",
          utcOffsets: utcOffsetTable([axis.startMs, axis.endMs], "Europe/London"),
        },
        quota: quotaFixture,
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    // 23:30Z on 10 April is 00:30 BST on 11 April; clamping the usage table's
    // last entry (GMT, from March) would print 10 Apr.
    expect(images.documents[0]).toContain("11 Apr");
    expect(images.documents[0]).not.toContain("10 Apr");

    // A quota re-read that moves the offset in force at the projection's end
    // redraws the figure: this table reads that instant as GMT, so the date it
    // dates changes and the figure cannot keep the old one.
    quotaFixture.utcOffsets = [{ fromMs: axis.endMs, offsetSeconds: 0 }];
    harness.tokens.invalidate({ topic: "quota.changed", at: 1 });
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(2);
    expect(images.live()).toBe(1);
    expect(images.documents[1]).toContain("10 Apr");
  });

  it("does not re-decode a figure when only the quota table's opening instant moves", async () => {
    // Every quota poll rebuilds the table's opening entry (the poll minus its
    // two-day margin). The offsets it names, and the instant the projection ends
    // at, do not move, so the figure keeps its image.
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const axis = { startMs: Date.UTC(2026, 2, 10, 7, 0), endMs: Date.UTC(2026, 2, 10, 12, 0) };
    const resetAtMs = Date.UTC(2026, 3, 10, 23, 30);
    const quotaFixture = runwayQuota(
      resetAtMs,
      utcOffsetTable([axis.endMs, resetAtMs], "Europe/London"),
    );
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        usage: {
          ...usageOnAxis(axis),
          timeZone: "Europe/London",
          utcOffsets: utcOffsetTable([axis.startMs, axis.endMs], "Europe/London"),
        },
        quota: quotaFixture,
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);

    quotaFixture.utcOffsets = utcOffsetTable([axis.endMs + 86_400_000, resetAtMs], "Europe/London");
    harness.tokens.invalidate({ topic: "quota.changed", at: 1 });
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);
    expect(images.live()).toBe(1);
  });

  it("does not re-decode a window with no runway when only the quota table moves", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const axis = { startMs: Date.UTC(2026, 2, 10, 7, 0), endMs: Date.UTC(2026, 2, 10, 12, 0) };
    // The default quota cards carry no runway row for this window, so its axis
    // stops at the usage answer and no drawn instant reads the quota table.
    const quotaFixture: Partial<QuotaSnapshot> = {
      utcOffsets: utcOffsetTable([axis.endMs], "Europe/London"),
    };
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        usage: {
          ...usageOnAxis(axis),
          timeZone: "Europe/London",
          utcOffsets: utcOffsetTable([axis.startMs, axis.endMs], "Europe/London"),
        },
        quota: quotaFixture,
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);

    quotaFixture.utcOffsets = utcOffsetTable([axis.endMs], "Asia/Tokyo");
    harness.tokens.invalidate({ topic: "quota.changed", at: 1 });
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);
  });

  it("dates an instant before the quota table's first entry in the usage answer's zone", async () => {
    // A stale usage answer and a quota answer polled after the reset: the quota
    // table opens after the projection's only drawn instant, so the offset it
    // opens with is that poll's margin, not a reading of this instant.
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const axis = {
      startMs: Date.UTC(2026, 2, 28, 6, 0),
      endMs: Date.UTC(2026, 2, 28, 11, 0),
    };
    const resetAtMs = Date.UTC(2026, 2, 28, 13, 0);
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        usage: {
          ...usageOnAxis(axis),
          timeZone: "Europe/London",
          utcOffsets: utcOffsetTable([axis.startMs, axis.endMs], "Europe/London"),
        },
        quota: runwayQuota(resetAtMs, [
          { fromMs: Date.UTC(2026, 2, 29, 12, 0), offsetSeconds: 3600 },
        ]),
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    // 13:00Z on 28 March is still GMT; clamping the quota table's opening entry
    // (BST, two days before its own poll) would date the axis end 14:00.
    expect(images.documents[0]).toContain("13:00");
    expect(images.documents[0]).not.toContain("14:00");
  });

  it("switches the Usage axis offset at a DST change the table names", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    // 00:00Z–20:00Z on 29 March 2026: the whole axis is inside 36 hours, so the
    // ticks print clocks, and Europe/London's clocks go forward at 01:00Z.
    const axis = { startMs: Date.UTC(2026, 2, 29, 0, 0), endMs: Date.UTC(2026, 2, 29, 20, 0) };
    const harness = createHarness(
      {},
      {},
      {
        charts: { theme, images: images.service },
        usage: {
          ...usageOnAxis(axis),
          utcOffsets: [
            { fromMs: axis.startMs - 86_400_000, offsetSeconds: 0 },
            { fromMs: Date.UTC(2026, 2, 29, 1, 0), offsetSeconds: 3600 },
          ],
        },
      },
    );
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    // The start tick is still GMT (`00:00`); the middle and end ticks are past
    // the change and read BST (`11:00`, `21:00`). One offset for the whole axis
    // would read `01:00`/`12:00`/`21:00` or `00:00`/`10:00`/`20:00`.
    expect(images.documents[0]).toContain("00:00");
    expect(images.documents[0]).toContain("11:00");
    expect(images.documents[0]).toContain("21:00");
    expect(images.documents[0]).not.toContain("10:00");
    expect(images.documents[0]).not.toContain("20:00");
  });

  it("keeps one live chart image per drawn placement, through a range change and a card's disappearance", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    // The answer a re-read returns: the test moves it to make a card leave.
    const usageFixture: Partial<UsageSnapshot> = {};
    const harness = createHarness(
      {},
      {},
      { charts: { theme, images: images.service }, usage: usageFixture },
    );
    showTab(harness, "usage");
    let tree = await renderPanelSettled(harness);

    // One account, one quota window: one placement, one figure.
    let placements = nodesOf(tree, "surface").length;
    expect(placements).toBe(1);
    expect(images.created).toHaveLength(placements);
    expect(images.live()).toBe(placements);

    // The chart the range change draws is a new figure for the same placement:
    // the card stays, its image is replaced, and the one it replaced is freed.
    pick(tree, "usage-range", "24h");
    tree = await renderPanelSettled(harness);
    expect(harness.requests()).toContain('usage:{"range":"24h"}');
    placements = nodesOf(tree, "surface").length;
    expect(placements).toBe(1);
    expect(images.created.length).toBeGreaterThan(1);
    expect(images.live()).toBe(placements);

    // The account leaves the answer: the card that owns the figure leaves the
    // frame, and the sweep at that frame's end gives the image back.
    usageFixture.accounts = [];
    harness.tokens.invalidate({ topic: "quota.changed", scope: "usage-history", at: 1 });
    tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).toContain(
      "No usage history has been collected yet. Open Quota and let the existing provider poll record observations.",
    );
    placements = nodesOf(tree, "surface").length;
    expect(placements).toBe(0);
    expect(images.live()).toBe(0);
  });

  it("repaints the crosshair and the readout on a pointer move without decoding the figure again", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness({}, {}, { charts: { theme, images: images.service } });
    showTab(harness, "usage");
    const tree = await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);

    // The inspected step is the second reading, whose 80 -> 62 fall is the
    // fixture's measured change (`USAGE` above).
    const move = chartSurfaceOf(tree).onPointerMove as
      | ((event: { inside: boolean; nx: number; ny: number }) => void)
      | undefined;
    expect(move).toBeTypeOf("function");
    move?.({ inside: true, nx: 0.75, ny: 0.5 });

    // The panel's memo covers the charts' own inspection generation, so the very
    // next frame draws what the pointer chose.
    const repainted = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(repainted)).toContain("Change of allowance");
    // A pointer move is a node over the kept figure: it asked for no decode.
    expect(images.created).toHaveLength(1);
    expect(images.live()).toBe(1);
  });

  it("repaints the crosshair and the readout on a keyboard inspection without decoding the figure again", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness({}, {}, { charts: { theme, images: images.service } });
    showTab(harness, "usage");
    const tree = await renderPanelSettled(harness);
    expect(images.created).toHaveLength(1);

    // `End` takes the last step, which is the fixture's measured fall.
    const keys = chartSurfaceOf(tree).onKeyDown as ((event: { key: string }) => void) | undefined;
    expect(keys).toBeTypeOf("function");
    keys?.({ key: "End" });

    const repainted = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(repainted)).toContain("Change of allowance");
    // The keyboard's step is the readable one too: the surface names it.
    const name = chartSurfaceOf(repainted).label as string;
    expect(name).toContain("observed change");
    expect(name).toContain("Remaining 62.00%");
    // One figure, still: the key moved the crosshair, not the chart.
    expect(images.created).toHaveLength(1);
    expect(images.live()).toBe(1);
  });

  it("re-decodes every Usage figure in the new palette after a theme change", async () => {
    const images = countingImages();
    const answers = themeAnswers();
    const { theme, changed } = createFakeTheme(answers);
    const harness = createHarness({}, {}, { charts: { theme, images: images.service } });
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    // The grid ink is what a figure writes into its SVG (`usageStep.grid`).
    expect(images.documents[0]).toContain(answers["border-base"]);
    expect(images.live()).toBe(1);

    answers["border-base"] = "#404040ff";
    changed.emit(A_THEME);
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // 1.4.0's colours were CSS and changed with the theme; an image carries the
    // colours it was decoded with, so the figure is decoded once more - and the
    // release follows the new decode (`Images.Release` frees what nothing draws).
    expect(images.order).toEqual(["FromSvg", "FromSvg", "Release"]);
    expect(images.documents[1]).toContain("#404040ff");
    expect(images.live()).toBe(1);
  });

  it("gives the Usage figures back on a tab switch, and decodes them again on return", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness({}, {}, { charts: { theme, images: images.service } });
    showTab(harness, "usage");
    await renderPanelSettled(harness);
    expect(images.live()).toBe(1);

    // The frame that builds Quota draws no chart, so the sweep at its end frees
    // the Usage placement (`src/psychoscript/ui/charts/chart-host.ts:13-16`).
    showTab(harness, "quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(images.live()).toBe(0);

    showTab(harness, "usage");
    const back = await renderPanelSettled(harness);
    expect(nodesOf(back, "surface")).toHaveLength(1);
    expect(images.live()).toBe(1);
  });

  it("waits for the history payload of the range before starting the Usage activity read", async () => {
    const harness = createHarness();
    harness.hold("usage");
    showTab(harness, "usage");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // 1.4.0 started the enrichment only once `displayed() !== undefined`, so a
    // slow history read never delays or re-triggers the chart read
    // (`74e8fcfd:src/ui/routes.tsx:572-581`).
    expect(harness.countOf("usage")).toBe(1);
    expect(harness.countOf("usageActivity")).toBe(0);

    harness.release("usage");
    await harness.settleReads();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("usageActivity")).toBe(1);
  });

  it("marks the latest balance and the recorded figures busy while a newer read is on its way", async () => {
    const harness = createHarness({}, {}, { activity: recordedActivity(4321) });
    showTab(harness, "usage");
    await renderPanelSettled(harness);

    harness.hold("usage");
    harness.hold("usageActivity");
    // A local history write re-reads both of the tab's answers; their last
    // answers stay on screen while the new requests are in flight
    // (`74e8fcfd:src/ui/routes.tsx:607-611`).
    harness.tokens.invalidate({ topic: "quota.changed", scope: "usage-history", at: 1 });
    const refreshing = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const labels = nodesOf(refreshing, "loader").map(
      (node) => (node.args[0] as { label?: string }).label,
    );
    expect(labels).toContain("Updating the latest observed balance");
    expect(labels).toContain("Updating recorded tokens and cost");

    harness.release();
    await harness.settleReads();
  });

  it("adds the recorded totals a window's own intervals carry to its header", async () => {
    // 4321 tokens is the interval's own total; the card's totals are 800, so the
    // figure can only come from `recordedTotals`.
    const harness = createHarness({}, {}, { activity: recordedActivity(4321) });
    showTab(harness, "usage");
    const texts = textsOf(await renderPanelSettled(harness));

    expect(texts.join("\n")).toContain("4.3k tokens");
    // The monitored burn is still the history's, drawn beside the recorded sum
    // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:465-480`).
    expect(texts).toContain("Monitored 18% usage");
  });

  it("keeps an imported harness section only when no card of its quota provider covers it", async () => {
    const harness = createHarness(
      {},
      {},
      {
        activity: {
          importedActivity: [importedSection("claude-code", 500), importedSection("codex", 700)],
        },
      },
    );
    showTab(harness, "usage");
    const tree = await renderPanelSettled(harness);
    const regions = regionsOf(tree);

    // Claude Code bills `claude-agent`, which this answer has no card for, so its
    // history keeps its own section; Codex bills the OpenAI card above it
    // (`74e8fcfd:src/ui/components/usage-imported.tsx:11-32`).
    const data = harness.surface.reads.usageActivityFor("current").data();
    expect(data?.importedActivity).toHaveLength(2);
    expect(regions).toContain(
      "Imported from Claude Code — recorded activity, not attributed to quota",
    );
    expect(regions).not.toContain(
      "Imported from Codex — recorded activity, not attributed to quota",
    );
    expect(regions).not.toContain(
      "Imported from Codex - recorded activity, not attributed to quota",
    );
    // And the figures really are drawn, not only the section.
    expect(textsOf(tree)).toContain("No imported token activity in this range.");
  });
});

/* The topbar's stale mark ---------------------------------------------------- */

/** The topbar's retry, by the name v1.4.0 gave it (`panel.tsx:274`). */
function staleRetryOf(tree: unknown): FakeNode | undefined {
  return nodesOf(tree, "button").find(
    (node) => (node.args[0] as { label?: string }).label === "Retry dashboard data",
  );
}

/** The topbar itself: the one frame that is the panel's focus group. */
function topbarOf(tree: unknown): FakeNode | undefined {
  return nodesOf(tree, "frame").find((node) => (node.args[0] as { key?: string }).key === "topbar");
}

describe("the topbar's stale mark", () => {
  it("names the transport while it is not live, and offers no retry while it opens", async () => {
    let connection: boolean | undefined;
    const harness = createHarness({}, {}, { connected: () => connection });

    const opening = await renderPanelSettled(harness);
    // `panel.tsx:195`: a transport that has not reported yet says it is
    // connecting, and 1.4.0 drew no retry beside that word (`:270`) — there is
    // nothing to retry while the stream is still opening.
    expect(textsOf(opening)).toContain("Connecting…");
    expect(staleRetryOf(opening)).toBeUndefined();

    connection = false;
    const dropped = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // `:196`: a dropped transport says so, and the retry appears with it.
    expect(textsOf(dropped)).toContain("Reconnecting…");
    expect(textsOf(dropped)).not.toContain("Connecting…");
    expect(staleRetryOf(dropped)).toBeDefined();

    connection = true;
    const live = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // `:264`: the group is drawn only while there is something to say, so a
    // live connection with no failed read draws neither word nor button.
    expect(textsOf(live)).not.toContain("Reconnecting…");
    expect(staleRetryOf(live)).toBeUndefined();
  });

  it("says which settings read failed, and whether an answer survived it", async () => {
    // The first settings read failed: there is no payload to keep.
    const failed = createHarness({}, {}, { failing: ["settings"] });
    const unavailable = await renderPanelSettled(failed);
    // `panel.tsx:198-199`.
    expect(textsOf(unavailable)).toContain("Display settings unavailable");
    expect(staleRetryOf(unavailable)).toBeDefined();

    // A later failure keeps the answer it had, and the mark says so (`:200`).
    const stale = createHarness({}, {}, { failingAfterFirstAnswer: ["settings"] });
    renderPanel(stale.surface, stale.view, PANEL_PROPS);
    await stale.settleReads();
    stale.surface.retry();
    renderPanel(stale.surface, stale.view, PANEL_PROPS);
    await stale.settleReads();
    const kept = renderPanel(stale.surface, stale.view, PANEL_PROPS);
    expect(textsOf(kept)).toContain("Display settings may be stale");
  });

  it("says the routed answer may be stale when a refresh did not land", async () => {
    const harness = createHarness({}, {}, { failingAfterFirstAnswer: ["quota"] });
    const tree = await renderQuotaAfterFailedRefresh(harness);

    // `panel.tsx:202-210`: 1.4.0's route reported its own payload
    // (`src/ui/routes.tsx:414-419`) and the shell asked its quota read too
    // (`:206`). Both are the same two questions here, so the mark appears for
    // either.
    expect(textsOf(tree)).toContain("Data may be stale");
    expect(staleRetryOf(tree)).toBeDefined();
  });

  it("presses the panel's one retry, inside the topbar's single focus group", async () => {
    const harness = createHarness({}, {}, { connected: () => false });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    const retry = staleRetryOf(tree);
    expect(retry).toBeDefined();
    const topbar = topbarOf(tree);
    // One Tab stop for the set, arrow keys between its controls: `focusGroup`
    // is the contract's roving tabindex (`opencode.d.ts:1307-1311`), and the
    // frame is the node that carries it.
    expect((topbar?.args[0] as { focusGroup?: boolean }).focusGroup).toBe(true);
    expect(nodesOf(topbar, "button")).toContain(retry);

    // `panel.tsx:275` asks `panel.retry()`, which is this surface's own: one
    // mechanism, the same one the masthead's Refresh presses.
    harness.forgetRequests();
    (retry?.args[0] as { onPress: () => void }).onPress();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("quota")).toBe(1);
    expect(harness.countOf("home")).toBe(1);
  });
});

/* The topbar's build badge and health read ---------------------------------- */

const MISMATCH = "Build mismatch · restart OpenCode";

/** 1.4.0's build badge, by the key the panel gives it. */
function buildBadgeOf(tree: unknown): FakeNode | undefined {
  return nodesOf(tree, "box").find(
    (node) => (node.args[1] as { key?: unknown } | undefined)?.key === "build-mismatch",
  );
}

/** The topbar's children keys, in draw order. */
function topbarKeys(tree: unknown): string[] {
  const topbar = topbarOf(tree);
  const children = topbar?.args[1];
  if (!Array.isArray(children)) return [];
  return children.map((child) => {
    if (!isNode(child)) return "";
    // `ui.frame`/`ui.row` take their props first; `ui.box` takes a style, then
    // its props, so the key lives one argument later there.
    const props = (child.args[1] as { key?: unknown } | undefined)?.key;
    const style = (child.args[0] as { key?: unknown } | undefined)?.key;
    return String(props ?? style ?? child.kind);
  });
}

describe("the topbar's build badge", () => {
  it("draws 1.4.0's restart hint for a different build, before the gear", async () => {
    const harness = createHarness({}, {}, { health: { build: "9999999" } });
    const tree = await renderPanelSettled(harness);

    const badge = buildBadgeOf(tree);
    if (badge === undefined) throw new Error("no build badge in the rendered tree");
    // The sentence and the title are 1.4.0's own
    // (`build-info.tsx:16-29`), and `<output>` is the role status
    // (`opencode.d.ts:154`).
    expect(textsOf(badge)).toEqual([MISMATCH]);
    expect((badge.args[1] as { role?: unknown }).role).toBe("status");
    expect((badge.args[1] as { help?: unknown }).help).toContain(
      "Restart OpenCode so both use the same build",
    );

    // It sits in the actions, after Refresh and before the settings gear
    // (`74e8fcfd:src/native/panel.tsx:262-291`).
    const keys = topbarKeys(tree);
    expect(keys.indexOf("build-mismatch")).toBeGreaterThan(keys.indexOf("refresh"));
    expect(keys.indexOf("build-mismatch")).toBeLessThan(keys.indexOf("open-settings"));
  });

  it("stays quiet for a matching build or an older contract", async () => {
    const matching = await renderPanelSettled(createHarness());
    expect(buildBadgeOf(matching)).toBeUndefined();

    // A contract mismatch is the stronger gate; the build hint is not added
    // beside it (`74e8fcfd:src/ui/view-model.ts:25`).
    const contract = await renderPanelSettled(
      createHarness({}, {}, { health: { contractVersion: DASHBOARD_CONTRACT_VERSION - 1 } }),
    );
    expect(buildBadgeOf(contract)).toBeUndefined();
  });
});

describe("the topbar's health read", () => {
  it("reads while visible, on re-entry, on a reconnect and on retry", async () => {
    let reconnects = 0;
    const harness = createHarness({}, {}, { reconnects: () => reconnects });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(1);

    // A second visible frame is not a second read.
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(1);

    // A hidden tab asks for nothing...
    renderPanel(harness.surface, harness.view, { ...PANEL_PROPS, active: false });
    expect(harness.countOf("health")).toBe(1);

    // ...and returning to it refreshes health, as 1.4.0's visible effect did
    // (`74e8fcfd:src/native/panel-state.ts:206-215`).
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(2);

    // No dashboard event invalidates health.
    harness.tokens.bumpAll();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(2);

    // A recovered drop moves the reconnect generation, which is part of what
    // every read answers (`:235-240`).
    reconnects = 1;
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(3);

    // Retry refreshes it explicitly (`:285-288`).
    harness.surface.retry();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(4);
  });

  it("joins a health read already in flight when the tab returns, with no follow-up", async () => {
    const harness = createHarness();
    harness.hold("health");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.countOf("health")).toBe(1);

    // The tab leaves and comes back while the read is still open. 1.4.0's
    // `refreshHealth` joined it with no follow-up
    // (`74e8fcfd:src/native/panel-state.ts:138-151`), so the answer that lands
    // is the one this entry asked for.
    renderPanel(harness.surface, harness.view, { ...PANEL_PROPS, active: false });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.countOf("health")).toBe(1);

    harness.release("health");
    await harness.settleReads();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(1);
  });

  it("joins a health read already in flight on Retry, with no follow-up", async () => {
    const harness = createHarness();
    harness.hold("health");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.countOf("health")).toBe(1);

    // Retry asks for health again (`:285-288`), but the read already open is
    // the answer: 1.4.0's `refreshHealth` joined it (`:138-151`).
    harness.surface.retry();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.countOf("health")).toBe(1);

    harness.release("health");
    await harness.settleReads();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("health")).toBe(1);
  });

  it("marks the data stale when the health read failed", async () => {
    const harness = createHarness({}, {}, { failing: ["health"] });
    const tree = await renderPanelSettled(harness);
    // 1.4.0's topbar asked `healthError()` (`74e8fcfd:src/native/panel.tsx:207`).
    expect(textsOf(tree)).toContain("Data may be stale");
  });
});

describe("the topbar's reconnect rule", () => {
  it("keeps the mark until a read started after the reconnect lands", async () => {
    let reconnects = 0;
    const harness = createHarness({}, {}, { reconnects: () => reconnects });
    let tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).not.toContain("Display settings may be stale");
    expect(textsOf(tree)).not.toContain("Data may be stale");

    // The stream drops and recovers while the panel is open. Quota is held so
    // the routed answer cannot land in the same turn as the settings one.
    reconnects = 1;
    harness.hold("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // Before any read lands, settings still belongs to generation 0; 1.4.0
    // checked settingsStale first (`74e8fcfd:src/native/panel-state.ts:260-261`).
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).toContain(
      "Display settings may be stale",
    );

    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // Settings landed at generation 1; the routed quota answer did not, so the
    // route's own reconnect rule still marks it (`src/ui/routes.tsx:143-155`).
    expect(textsOf(tree)).toContain("Data may be stale");
    expect(textsOf(tree)).not.toContain("Display settings may be stale");

    // The post-reconnect answer lands: the mark goes with it.
    harness.release("quota");
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(tree)).not.toContain("Data may be stale");
  });
});

describe("the stale mark follows the answers a route draws", () => {
  it("keeps Usage marked until its own history read after a reconnect lands", async () => {
    let reconnects = 0;
    const harness = createHarness({}, {}, { reconnects: () => reconnects });
    showTab(harness, "usage");
    let tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).not.toContain("Data may be stale");

    // The stream returns while the Usage tab's history read is held: settings
    // and health land under the new generation, the history answer does not.
    reconnects = 1;
    harness.hold("usage");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // 1.4.0's Usage route reported its own read after a reconnect
    // (`74e8fcfd:src/ui/routes.tsx:584-586`).
    expect(textsOf(tree)).toContain("Data may be stale");

    // The answer asked for under the new generation lands: the mark goes.
    harness.release("usage");
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(tree)).not.toContain("Data may be stale");
    // The history read is the tab's own: one for the first frame, one after the
    // reconnect, and no second request for the chrome that also renders.
    expect(harness.countOf("usage")).toBe(2);
  });

  it("marks Analytics from the home payload's own stale flag, as its route did", async () => {
    const harness = createHarness({ stale: true });
    showTab(harness, "analytics");
    // `74e8fcfd:src/ui/routes.tsx:730`: the Analytics route reported the home
    // payload's `stale` flag itself.
    expect(textsOf(await renderPanelSettled(harness))).toContain("Data may be stale");
  });

  it("marks Analytics from the home payload's usage half, as its route did", async () => {
    const harness = createHarness({ stale: false, usage: { ...HOME.usage, stale: true } });
    showTab(harness, "analytics");
    // The same sentence, from the second flag that route read
    // (`74e8fcfd:src/ui/routes.tsx:730`).
    expect(textsOf(await renderPanelSettled(harness))).toContain("Data may be stale");
  });

  it("keeps Analytics marked until the home answer after a reconnect lands", async () => {
    let reconnects = 0;
    const harness = createHarness({}, {}, { reconnects: () => reconnects });
    showTab(harness, "analytics");
    let tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).not.toContain("Data may be stale");

    // The Analytics level's projects list is the home answer's; the grouped
    // answer lands under the new generation while home is held.
    reconnects = 1;
    harness.hold("home");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // 1.4.0's Analytics route reported the home payload after a reconnect
    // (`74e8fcfd:src/ui/routes.tsx:723-731`), `stale` flag included.
    expect(textsOf(tree)).toContain("Data may be stale");

    harness.release("home");
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(tree)).not.toContain("Data may be stale");
    expect(harness.countOf("home")).toBe(2);
  });

  it("marks Usage when its history refresh did not land", async () => {
    const harness = createHarness({}, {}, { failingAfterFirstAnswer: ["usage"] });
    showTab(harness, "usage");
    let tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).not.toContain("Data may be stale");

    // A local history change is what asks the tab's charts again; the kept
    // answer is what the body draws, and the failed refresh leaves the read
    // failed (`src/psychoscript/ui/state.ts`).
    harness.tokens.invalidate({ topic: "quota.changed", scope: "usage-history", at: 1 });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(tree)).toContain("Data may be stale");
  });

  it("marks Analytics when a home refresh did not land", async () => {
    const harness = createHarness({}, {}, { failingAfterFirstAnswer: ["home"] });
    showTab(harness, "analytics");
    let tree = await renderPanelSettled(harness);
    expect(textsOf(tree)).not.toContain("Data may be stale");

    harness.surface.retry();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(tree)).toContain("Data may be stale");
  });
});

/**
 * Renders until the frame asks for nothing new.
 *
 * A level can ask for its answer, then the answer's own second read once it
 * lands: the host redraws on that settle, so a test that renders once more than
 * the reads it started would draw a level's first pass forever. Nothing here
 * waits on time; a settle is an awaited promise and a frame is a call.
 */
async function renderPanelSettled(harness: ReturnType<typeof createHarness>) {
  const key = () => `panel-${harness.surface.router.route().name}`;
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

    showTab(harness, "analytics");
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

    showTab(harness, "models");
    const models = await renderPanelSettled(harness);
    expect(shapeOf(models)).not.toBe(shapeOf(analytics));
    expect(harness.requests()).toContain('groups:{"range":"7d","dimension":"model"}');
    expect(textsOf(models)).toContain("Ranked by cost");
  });

  it("orders the ranking by the state's own sort", async () => {
    const harness = createHarness();
    showTab(harness, "models");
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
    showTab(harness, "analytics");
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

/* The Analytics tab's home view ---------------------------------------------- */

/**
 * A home answer the Analytics tab can draw a figure for: two adjacent day-buckets,
 * so a test can walk from one chart column to the next, and two projects whose
 * Activity and Tokens orders are each other's reverse, so a test can tell the
 * mode the list was sorted in.
 */
function homeWithBuckets(): Partial<HomeSnapshot> {
  // The bucket before `BUCKET`, inside the same window: adjacent columns with no
  // gap the pointer could cross besides the one between the boxes.
  const earlier = {
    startMs: BOUNDARY.startMs - 50_000_000,
    endMs: BOUNDARY.startMs,
    tokens: tokens(800, 0.1),
  };
  return {
    usage: { ...HOME.usage, buckets: [earlier, BUCKET] },
    projects: [
      {
        ...PROJECT_ACTIVITY,
        projectId: "proj_old",
        name: "Older project",
        tokens: tokens(5000, 1),
        latestActivityAtMs: 1_699_800_000_000,
        buckets: [tokens(4000, 0.8), tokens(1000, 0.2)],
      },
      {
        ...PROJECT_ACTIVITY,
        projectId: "proj_new",
        name: "Newer project",
        tokens: tokens(1200, 0.2),
        latestActivityAtMs: 1_699_950_000_000,
        buckets: [tokens(900, 0.15), tokens(300, 0.05)],
      },
    ],
  };
}

/** The node whose props or overrides carry `key`. */
function nodeKeyed(tree: unknown, key: string): FakeNode {
  for (const kind of ["col", "row", "box", "frame"]) {
    const found = nodesOf(tree, kind).find((candidate) =>
      candidate.args.some(
        (arg) => typeof arg === "object" && arg !== null && (arg as { key?: unknown }).key === key,
      ),
    );
    if (found !== undefined) return found;
  }
  throw new Error(`no node keyed "${key}" in the rendered tree`);
}

/** A node's own style props, which is where an emphasis is drawn. */
function styleOf(tree: unknown, key: string): Record<string, unknown> {
  return nodeKeyed(tree, key).args[0] as Record<string, unknown>;
}

/**
 * The hover handler a host would fire for this node.
 *
 * A pointer's arrival and departure are the only emphasis signal contract 1.21
 * reports (`opencode.d.ts:437-443`, `:940`), so a render test drives them as the
 * host does: one `entered` event at a time.
 */
function hoverOf(node: FakeNode): (event: { entered?: boolean }) => void {
  const handler = node.args
    .map((arg) =>
      typeof arg === "object" && arg !== null ? (arg as { onHover?: unknown }).onHover : undefined,
    )
    .find((candidate) => typeof candidate === "function");
  if (typeof handler !== "function") throw new Error("the node declares no onHover");
  return handler as (event: { entered?: boolean }) => void;
}

/** The chart's bucket columns: the role-button boxes over the plot, in draw order. */
function bucketHitsOf(tree: unknown): FakeNode[] {
  return nodesOf(tree, "box").filter((candidate) => {
    const overrides = candidate.args[1] as { role?: unknown; label?: unknown } | undefined;
    return overrides?.role === "button" && String(overrides.label ?? "").includes("total ");
  });
}

/** The chart's bucket column at one index. */
function bucketHitAtOf(tree: unknown, index: number): FakeNode {
  const hit = bucketHitsOf(tree)[index];
  if (hit === undefined) throw new Error(`no bucket column ${index} in the rendered chart`);
  return hit;
}

/** The chart's first bucket column: the role-button box over the plot. */
function bucketHitOf(tree: unknown): FakeNode {
  return bucketHitAtOf(tree, 0);
}

describe("the Analytics tab's home view", () => {
  it("draws the range chart, then the projects, with 1.4.0's own order control", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      homeWithBuckets(),
      {},
      { charts: { theme, images: images.service } },
    );
    showTab(harness, "analytics");
    const tree = await renderPanelSettled(harness);
    const texts = textsOf(tree);

    // The range's chart: 1.4.0's title for a day-bucketed answer
    // (`src/ui/format-no-intl.ts:149-151`), and one decoded figure.
    expect(texts).toContain("Daily token usage");
    expect(images.created).toHaveLength(1);
    expect(images.live()).toBe(1);
    // The chart, then the projects: `HomeView`'s own order
    // (`74e8fcfd:src/ui/views/home.tsx:226-231`, `:255-305`).
    expect(texts.indexOf("Daily token usage")).toBeLessThan(texts.indexOf("Projects"));
    // The projects are one named region, so a reader meets them as a section
    // (`src/psychoscript/ui/analytics-home.ts:404`).
    expect(nodeKeyed(tree, "analytics-projects").args[1]).toMatchObject({
      role: "region",
      label: "Projects",
    });

    // Activity is 1.4.0's default order, and its own words (`src/ui/sorting.ts:12-17`).
    expect(texts.indexOf("Newer project")).toBeLessThan(texts.indexOf("Older project"));
    const control = controlOf(tree, "projects-sort");
    expect(control.label).toBe("Sort projects");
    expect(control.value).toBe("activity");
    expect(control.items?.map((item) => item.label)).toEqual(["Activity", "Tokens"]);

    // The other order, from the control the header draws
    // (`74e8fcfd:src/ui/components/sort-control.tsx:7-25`).
    pick(tree, "projects-sort", "tokens");
    expect(harness.surface.state.projectSort).toBe("tokens");
    const sorted = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));
    expect(sorted.indexOf("Older project")).toBeLessThan(sorted.indexOf("Newer project"));
  });

  it("makes a project row a keyboard stop, as 1.4.0's link was", async () => {
    const harness = createHarness(homeWithBuckets());
    showTab(harness, "analytics");
    const tree = await renderPanelSettled(harness);

    // 1.4.0's row was an `<a href>` (`74e8fcfd:src/ui/views/home.tsx:279-300`),
    // so Tab reached it; a host row is focusable only when it says so
    // (`opencode.d.ts:929-930`).
    expect(nodeKeyed(tree, "proj_new").args[1]).toMatchObject({
      role: "button",
      focusable: true,
    });
  });

  it("draws a failed home read's own error card on Analytics, with a retry that re-reads it", async () => {
    const harness = createHarness({}, {}, { failing: ["home"] });
    showTab(harness, "analytics");
    const tree = await renderPanelSettled(harness);

    // 1.4.0's Analytics route answered a failed home read with its QueryState
    // error card: the read's message and a Retry that re-ran the route's query
    // (`74e8fcfd:src/ui/components/states.tsx:50-60`, `:90-113`). The tab must
    // not draw an empty body in its place.
    expect(textsOf(tree)).toContain("The server refused the request.");
    const retry = nodesOf(tree, "button").find(
      (node) => (node.args[0] as { text?: string }).text === "Retry",
    );
    expect(retry).toBeDefined();

    // The retry is the read: pressing it asks the home answer again.
    harness.forgetRequests();
    (retry?.args[0] as { onPress: () => void }).onPress();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(harness.countOf("home")).toBe(1);
  });

  it("emphasises the project a row or the chart names, and bridges the hand-off between them", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      homeWithBuckets(),
      {},
      { charts: { theme, images: images.service } },
    );
    showTab(harness, "analytics");
    const first = await renderPanelSettled(harness);
    const state = harness.surface.state;

    // A row's arrival selects it: the row keeps its ink and its peers fade
    // (`74e8fcfd:src/ui/styles.css:1243-1249`, `src/ui/views/home.tsx:170-173`).
    hoverOf(nodeKeyed(first, "proj_new"))({ entered: true });
    expect(state.projectPointer).toBe("proj_new");
    expect(state.projectRetained).toBe("proj_new");
    let frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBe("surface-hover");
    expect(styleOf(frame, "proj_old").opacity).toBe(0.55);

    // Its departure clears the live source but keeps the retained id: the host
    // reports no related target, so a move into the chart cannot be told from a
    // move into empty space (`opencode.d.ts:437-443`), and the id is what the
    // chart's arrival reads (`src/ui/views/home.tsx:178-193`).
    hoverOf(nodeKeyed(frame, "proj_new"))({ entered: false });
    expect(state.projectPointer).toBeUndefined();
    expect(state.projectRetained).toBe("proj_new");
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBeUndefined();

    // The chart's inspection carries the retained id into its own source, and
    // the row is emphasised again (`src/ui/components/usage-chart.tsx:470-475`).
    hoverOf(bucketHitOf(frame))({ entered: true });
    expect(state.projectChart).toBe("proj_new");
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBe("surface-hover");

    // The plot's own departure releases both (`usage-chart.tsx:458-461`,
    // `src/ui/views/home.tsx:201-205`). A single column's departure is not the
    // plot's and clears nothing; the walk test below pins that.
    hoverOf(nodeKeyed(frame, "analytics-usage-columns"))({ entered: false });
    expect(state.projectChart).toBeUndefined();
    expect(state.projectRetained).toBeUndefined();
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBeUndefined();
    expect(styleOf(frame, "proj_old").opacity).toBeUndefined();

    // The block's own departure clears whatever a pointer left behind
    // (`74e8fcfd:src/ui/views/home.tsx:213-217`, `:226-231`).
    hoverOf(nodeKeyed(frame, "proj_old"))({ entered: true });
    hoverOf(nodeKeyed(frame, "analytics-home"))({ entered: false });
    expect(state.projectPointer).toBeUndefined();
    expect(state.projectRetained).toBeUndefined();
  });

  it("keeps the project emphasised while the pointer walks from one chart bucket to the next", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      homeWithBuckets(),
      {},
      { charts: { theme, images: images.service } },
    );
    showTab(harness, "analytics");
    const state = harness.surface.state;
    let frame = await renderPanelSettled(harness);

    // A row hands its project to the chart through the retained id, then leaves
    // for the plot (`74e8fcfd:src/ui/views/home.tsx:164-193`).
    hoverOf(nodeKeyed(frame, "proj_new"))({ entered: true });
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    hoverOf(nodeKeyed(frame, "proj_new"))({ entered: false });
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(state.projectRetained).toBe("proj_new");

    // Bucket 0's arrival carries the retained id into the chart source
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:470-475`).
    hoverOf(bucketHitAtOf(frame, 0))({ entered: true });
    expect(state.projectChart).toBe("proj_new");
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // Leaving one column for the next is a column departure and an arrival, not
    // the hit surface's departure: 1.4.0 put the leave on their container
    // (`usage-chart.tsx:458-461`), so the project stays emphasised throughout.
    hoverOf(bucketHitAtOf(frame, 0))({ entered: false });
    expect(state.projectChart).toBe("proj_new");
    expect(state.projectRetained).toBe("proj_new");
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    hoverOf(bucketHitAtOf(frame, 1))({ entered: true });
    expect(state.projectChart).toBe("proj_new");
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBe("surface-hover");
    expect(styleOf(frame, "proj_old").opacity).toBe(0.55);

    // Only the plot's own departure surrenders it, as the hit container's did.
    hoverOf(nodeKeyed(frame, "analytics-usage-columns"))({ entered: false });
    expect(state.projectChart).toBeUndefined();
    expect(state.projectRetained).toBeUndefined();
    frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(styleOf(frame, "proj_new").fill).toBeUndefined();
  });

  it("releases the figure and the selection when the tab is left, and decodes a new one on return", async () => {
    const images = countingImages();
    const { theme } = createFakeTheme(themeAnswers());
    const harness = createHarness(
      homeWithBuckets(),
      {},
      { charts: { theme, images: images.service } },
    );
    showTab(harness, "analytics");
    const tree = await renderPanelSettled(harness);
    expect(images.live()).toBe(1);

    // A row's selection draws the project's composition over the stack: v1.4.0
    // rendered the overlay inside the same SVG, so the figure is decoded again
    // for the selected payload, once, and not per pointer move
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:144-196`).
    hoverOf(nodeKeyed(tree, "proj_new"))({ entered: true });
    const frame = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(images.created).toHaveLength(2);

    // The chart's inspection moves the tooltip and keeps the composition: no
    // third figure (`usage-stacked-chart-view.ts:337-367`).
    hoverOf(bucketHitOf(frame))({ entered: true });
    expect(harness.surface.state.projectChart).toBe("proj_new");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(images.created).toHaveLength(2);

    // Leaving the tab is the sweep the view's unmount was in 1.4.0: the figure
    // goes back, and so does the select the unmounted view owned
    // (`src/psychoscript/ui/charts/chart-host.ts:44-51`,
    // `74e8fcfd:src/ui/views/home.tsx:133-150`).
    showTab(harness, "quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(images.live()).toBe(0);
    expect(harness.surface.state.projectChart).toBeUndefined();
    expect(harness.surface.state.projectRetained).toBeUndefined();

    // Coming back decodes the same payload once more: the view is new, the
    // payload is not re-decoded per frame (`src/psychoscript/ui/charts/usage-stacked-chart-view.ts:337-367`).
    showTab(harness, "analytics");
    await renderPanelSettled(harness);
    expect(images.created).toHaveLength(3);
    expect(images.live()).toBe(1);
  });

  it("re-decodes the figure in the new palette after a theme change", async () => {
    const images = countingImages();
    const answers = themeAnswers();
    const { theme, changed } = createFakeTheme(answers);
    const harness = createHarness(
      homeWithBuckets(),
      {},
      { charts: { theme, images: images.service } },
    );
    showTab(harness, "analytics");
    await renderPanelSettled(harness);
    // The grid ink is what a figure writes into its SVG (`usageStacked.grid`).
    expect(images.documents[0]).toContain(answers["border-weak"]);

    answers["border-weak"] = "#404040ff";
    changed.emit(A_THEME);
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // An image carries the colours it was decoded with; the frame's memo version
    // covers the palette's digest, so the new inks are decoded once and the old
    // image released after them (`./panel.ts`, `panelVersion`).
    expect(images.order).toEqual(["FromSvg", "FromSvg", "Release"]);
    expect(images.documents[1]).toContain("#404040ff");
    expect(images.live()).toBe(1);
  });

  it("draws v1.4.0's empty section for a range with activity but no bucket", async () => {
    // The default answer records steps and no bucket: 1.4.0 told those apart from
    // a range with no activity at all (`74e8fcfd:src/ui/views/home.tsx:232-243`,
    // `src/ui/view-model.ts:270-280`).
    const harness = createHarness();
    showTab(harness, "analytics");
    const tree = await renderPanelSettled(harness);
    const texts = textsOf(tree);
    expect(texts).toContain("Daily token usage");
    expect(texts).toContain("No tokens were recorded in this range.");
    expect(regionsOf(tree)).toContain("Daily token usage");
    // No project was recorded in this range, and the section still says what it
    // is (`src/psychoscript/ui/analytics-home.ts:390`).
    expect(regionsOf(tree)).toContain("Projects");
  });

  it("re-reads the home answer on session activity while that tab draws its projects", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    showTab(harness, "analytics");
    await renderPanelSettled(harness);
    expect(harness.countOf("home")).toBe(1);

    // 1.4.0 bumped the home route's reload token on session activity
    // (`74e8fcfd:src/native/panel-state.ts:168-172`).
    harness.tokens.invalidate({ topic: "sessions.changed", at: 1 });
    await renderPanelSettled(harness);
    expect(harness.countOf("home")).toBe(2);

    // Off that tab the same event changes nothing the panel draws: the answer is
    // read there for the status line only, and its projects are not mounted.
    showTab(harness, "quota");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.tokens.invalidate({ topic: "sessions.changed", at: 2 });
    await renderPanelSettled(harness);
    expect(harness.countOf("home")).toBe(0);
  });
});

describe("the project › session › activity drilldown", () => {
  it("walks the levels, reads what each one draws, and the back path restores it", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    showTab(harness, "analytics");
    const overview = await renderPanelSettled(harness);
    expect(harness.surface.router.route()).toEqual({ name: "analytics" });

    press(overview, "Open this project");
    expect(harness.surface.router.route()).toEqual({ name: "project", projectId: "proj_1" });
    const project = await renderPanelSettled(harness);
    expect(harness.requests()).toContain('project:{"projectId":"proj_1","range":"7d"}');
    const projectTexts = textsOf(project);
    expect(projectTexts).toContain("Quota GUI");
    expect(projectTexts).toContain("Root session");
    expect(projectTexts).not.toContain("Usage activity");

    press(project, "Open this session");
    expect(harness.surface.router.route()).toEqual({
      name: "session",
      sessionId: "ses_root",
      projectId: "proj_1",
    });
    const session = await renderPanelSettled(harness);
    expect(harness.requests()).toContain('session:{"sessionId":"ses_root"}');
    expect(harness.requests()).toContain('usageActivity:{"range":"7d"}');
    const sessionTexts = textsOf(session);
    expect(sessionTexts).toContain("Usage activity");
    expect(sessionTexts).toContain("Root session");
    // The recorded activity is the account's, named as such.
    expect(sessionTexts).toContain("Recorded for this card, over the range.");

    harness.surface.router.back();
    expect(harness.surface.router.route()).toEqual({ name: "project", projectId: "proj_1" });
    const backTexts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));
    expect(backTexts).toContain("Root session");
    expect(backTexts).not.toContain("Usage activity");
    // The cached project answer is the one drawn, so going back re-reads nothing.
    expect(harness.countOf("project")).toBe(1);

    harness.surface.router.back();
    expect(harness.surface.router.route()).toEqual({ name: "analytics" });
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).toContain("Projects");
  });

  it("re-reads each level's answer when the range changes", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    showTab(harness, "analytics");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.router.setRange("30d");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('groups:{"range":"30d","dimension":"provider"}');

    harness.surface.router.open({ name: "project", projectId: "proj_1" });
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.router.setRange("7d");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('project:{"projectId":"proj_1","range":"7d"}');

    harness.surface.router.open({ name: "session", sessionId: "ses_root", projectId: "proj_1" });
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.router.setRange("24h");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('usageActivity:{"range":"24h"}');
  });
});

describe("the new reads' topics", () => {
  it("refreshes a grouped, project or activity answer only on activity", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    showTab(harness, "analytics");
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
    harness.surface.router.open({ name: "project", projectId: "proj_1" });
    await renderPanelSettled(harness);
    harness.forgetRequests();
    await renderPanelSettled(harness);
    expect(harness.countOf("project")).toBe(0);
    harness.tokens.invalidate({ topic: "sessions.changed", at: 4 });
    await renderPanelSettled(harness);
    expect(harness.countOf("project")).toBe(1);

    // And so does the recorded activity the session level ends with.
    harness.surface.router.open({ name: "session", sessionId: "ses_root", projectId: "proj_1" });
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

  it("reveals a mark's own session, and leaves the panel's route where it stands", async () => {
    // A strip drawn on a tab that is not the routed one: the mark stands for the
    // session this header was given, so its press has to carry that session.
    // 1.4.0's slot handler did exactly that much — `revealPanel(ctx, session)`,
    // with no navigation (`74e8fcfd:src/native/gui.tsx:200`), because the reveal
    // keeps the Panel's internal route (`74e8fcfd:src/native/panel-open.ts:6-14`).
    const harness = createHarness({}, {}, { routed: "ses_routed" });
    harness.surface.router.open({ name: "models" });
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });
    await harness.settleReads();
    const tree = renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });

    press(tree, "GitHub Copilot");
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_other" }]);
    expect(harness.surface.router.route()).toEqual({ name: "models" });
  });

  it("reveals the failed mark's own session, not the routed one", async () => {
    const harness = createHarness({}, {}, { failing: ["quota"], routed: "ses_routed" });
    harness.surface.router.open({ name: "models" });
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });
    await harness.settleReads();
    const tree = renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });
    expect(textsOf(tree)).toContain("Quota unavailable");

    press(tree, "Quota unavailable");
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_other" }]);
    // And it is a reveal, not a link: the route the panel stands on is kept, as
    // the failed mark's press was 1.4.0's slot handler too.
    expect(harness.surface.router.route()).toEqual({ name: "models" });
  });

  it("reveals in the routed session when there is one", async () => {
    // 1.4.0 resolved the reveal's session as `current() ?? list()[0]`
    // (`74e8fcfd:src/native/gui.tsx:114-118`). `Routed()` is contract 1.21's
    // form of `current()` (`opencode.d.ts:9822-9823`), so it wins whenever this
    // window shows a session — even with other sessions listed.
    const harness = createHarness({}, {}, { routed: "ses_routed", listed: ["ses_listed"] });
    harness.surface.revealPanel();
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_routed" }]);
  });

  it("reveals in the first listed session where nothing is routed", async () => {
    // The home screen routes no session, so the reveal falls back to
    // `list()[0]` as 1.4.0's did. What `List()` orders by is the host's business
    // (`opencode.d.ts:9817-9821`), so this is the first it lists. An open tab is
    // not a candidate: `Open()` (`opencode.d.ts:9824-9825`) was never consulted.
    const harness = createHarness(
      {},
      {},
      { listed: ["ses_listed", "ses_second"], opened: ["ses_open"] },
    );
    harness.surface.revealPanel();
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_listed" }]);
  });

  it("reveals in the routed session from the menu row, not the row's own", async () => {
    // `session.panel`'s row called `openDashboardPanel(ctx)` with no session:
    // the routed one, else the first listed one, revealed and with no route of
    // its own (`74e8fcfd:src/native/gui.tsx:240-246`).
    const harness = createHarness({}, {}, { routed: "ses_routed" });
    const host = createContributionHost();
    registerContributions(host.ctx as never, harness.surface, createCacheObserverStub());
    harness.surface.router.open({ name: "models" });

    const row = host.menuItems.find((item) => item.menu === "session.panel");
    if (row === undefined) throw new Error("no session.panel row was registered");
    row.run("ses_row");

    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_routed" }]);
    expect(harness.surface.router.route()).toEqual({ name: "models" });
  });

  it("leaves the route alone for a reveal that named no session", async () => {
    // The palette command and the settings page reveal the panel where it is:
    // 1.4.0's reveal kept its internal route (`panel-open.ts:6-14`).
    const harness = createHarness({}, {}, { routed: "ses_routed" });
    harness.surface.router.open({ name: "models" });
    harness.surface.revealPanel();
    expect(harness.surface.router.route()).toEqual({ name: "models" });
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_routed" }]);
  });

  it("opens the pill's session on its own page, as 1.4.0's pill navigated to", () => {
    // The pill's row named one session, and 1.4.0 navigated to `/session/<id>`
    // before revealing the panel (`74e8fcfd:src/native/gui.tsx:163-170`). It is
    // the one reveal that moves the route.
    const harness = createHarness();
    harness.surface.openSessionPanel("ses_pill");
    expect(harness.surface.router.route()).toEqual({ name: "session", sessionId: "ses_pill" });
    expect(harness.openedTabs()).toEqual([{ sessionId: "ses_pill", focus: true }]);
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_pill" }]);
  });
});

/* The Quota topbar's peak/off-peak strip ------------------------------------ */

/** The strip's root: the labelled group 1.4.0's fieldset was (`temporal-status.tsx:477`). */
function stripOf(tree: unknown): FakeNode | undefined {
  return nodesOf(tree, "frame").find(
    (node) => (node.args[0] as { label?: unknown }).label === "Temporal pricing status",
  );
}

/** Every phase group's key, in the order the strip draws them. */
function stripGroupKeys(tree: unknown): string[] {
  const strip = stripOf(tree);
  if (strip === undefined) return [];
  return nodesOf(strip, "row")
    .map((node) => String((node.args[0] as { key?: unknown }).key ?? ""))
    .filter((key) => key.startsWith("temporal-group-"));
}

/** One chip, by the exact name 1.4.0 gave its trigger (`temporal-status.tsx:436`). */
function chipNamed(tree: unknown, name: string): FakeNode {
  const strip = stripOf(tree);
  if (strip === undefined) throw new Error("no peak/off-peak strip in the rendered tree");
  const chip = nodesOf(strip, "row").find(
    (node) => (node.args[1] as { label?: unknown } | undefined)?.label === name,
  );
  if (chip === undefined) throw new Error(`no chip named "${name}" in the strip`);
  return chip;
}

/** One chip's disclosure, by the anchor key its tooltip carries. */
function chipTooltip(tree: unknown, providerId: string): FakeNode {
  const tooltip = nodesOf(tree, "tooltip").find(
    (node) => (node.args[0] as { key?: unknown }).key === `tip-temporal|${providerId}`,
  );
  if (tooltip === undefined) throw new Error(`no chip tooltip for "${providerId}"`);
  return tooltip;
}

function tooltipOpen(tooltip: FakeNode): unknown {
  return (tooltip.args[0] as { open?: unknown }).open;
}

describe("the Quota topbar's peak/off-peak strip", () => {
  it("draws the discovered providers grouped by phase, on the Quota route only", async () => {
    const harness = createHarness();
    const quota = await renderPanelSettled(harness);

    // 1.4.0's order (`temporal-status.tsx:451`): Peak, Off-peak, Mixed, Unknown.
    // The fixture carries one discovered provider in each of the first two, so
    // those are the two groups and each holds its own chip (`:467-473`).
    expect(stripGroupKeys(quota)).toEqual(["temporal-group-peak", "temporal-group-offpeak"]);
    // The trigger's name is 1.4.0's sentence, word for word (`:436`), and the
    // press is what opens the detail (`:431-449`).
    const openai = chipNamed(quota, "OpenAI: Peak. Show peak and off-peak details.");
    expect((openai.args[1] as { onPress?: unknown }).onPress).toBeTypeOf("function");
    chipNamed(quota, "Z.ai: Off-peak. Show peak and off-peak details.");

    // 1.4.0 mounted the strip inside its home route only
    // (`74e8fcfd:src/native/panel.tsx:328-335`), and no answer means nothing to
    // draw: it asked `homeSnapshot()?.temporal`.
    for (const tab of ["analytics", "models", "usage"] as const) {
      showTab(harness, tab);
      const tree = await renderPanelSettled(harness);
      expect(stripOf(tree)).toBeUndefined();
    }

    const failed = createHarness({}, {}, { failing: ["quota"] });
    const noAnswer = await renderPanelSettled(failed);
    expect(stripOf(noAnswer)).toBeUndefined();
  });

  it("honours the visibility override, and says when no account was discovered", async () => {
    const hidden = createHarness(
      {},
      { values: { "dashboard.temporalProviderOverrides": { openai: false } } },
    );
    // 1.4.0 filtered by override first and discovery second (`:462-466`).
    expect(stripGroupKeys(await renderPanelSettled(hidden))).toEqual(["temporal-group-offpeak"]);

    const undiscovered: TemporalProviderStatus = {
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      discovered: false,
      phase: "unknown",
      models: [],
      holidays: [],
    };
    const shown = createHarness(
      {},
      { values: { "dashboard.temporalProviderOverrides": { deepseek: true } } },
      {
        quota: {
          temporal: {
            generatedAtMs: 1_700_000_000_000,
            snapshot: { revision: "pinned-1", generatedAtMs: 1_700_000_000_000 },
            providers: [undiscovered],
          },
        },
      },
    );
    const tree = await renderPanelSettled(shown);
    // An explicit on wins over discovery (`:462-466`), and the opened body then
    // says the account was never found (`:383-385`).
    expect(stripGroupKeys(tree)).toEqual(["temporal-group-unknown"]);
    chipNamed(tree, "DeepSeek: Unknown. Show peak and off-peak details.");
    expect(textsOf(tree)).toContain("No account discovered for this provider yet.");
  });

  it("pins one chip's detail open, closes it on the second press or Escape, and forgets it off-route", async () => {
    const harness = createHarness();
    let tree = await renderPanelSettled(harness);
    expect(tooltipOpen(chipTooltip(tree, "openai"))).toBe(false);

    press(tree, "OpenAI: Peak.");
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(tooltipOpen(chipTooltip(tree, "openai"))).toBe(true);
    expect(tooltipOpen(chipTooltip(tree, "zai"))).toBe(false);

    // 1.4.0's popover pinned on a press and closed on the next one
    // (`src/ui/components/interactive-popover.tsx:161-181`).
    press(tree, "OpenAI: Peak.");
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(tooltipOpen(chipTooltip(tree, "openai"))).toBe(false);

    // Escape was the other key that closed it (`:161-181`), and the strip is the
    // focus group that carries it (`opencode.d.ts:1307-1313`).
    press(tree, "Z.ai: Off-peak.");
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(tooltipOpen(chipTooltip(tree, "zai"))).toBe(true);
    const onKey = (stripOf(tree)?.args[0] as { onKey?: () => void } | undefined)?.onKey;
    expect(onKey).toBeTypeOf("function");
    onKey?.();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(tooltipOpen(chipTooltip(tree, "zai"))).toBe(false);

    // The pin belongs to the Quota route: leaving it forgets what was open, so
    // the strip comes back closed.
    press(tree, "OpenAI: Peak.");
    harness.surface.router.open({ name: "models" });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    harness.surface.router.open({ name: "quota" });
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(tooltipOpen(chipTooltip(tree, "openai"))).toBe(false);
  });

  it("reads the detail's own times from the injected clock, and formats them without Intl", async () => {
    let now = 1_700_000_000_000;
    const harness = createHarness({}, {}, { clock: { now: () => now } });
    const quota = await renderPanelSettled(harness);
    // The fixture's OpenAI model changes one hour after the quota answer's own
    // `generatedAtMs`; the countdown is evaluated at the render's clock, as
    // 1.4.0's chip read `Date.now()` on every render
    // (`temporal-status.tsx:432`; the panel passed no `nowMs`, `panel.tsx:330-333`).
    expect(textsOf(chipTooltip(quota, "openai"))).toContain("Next change in 1h");
    // The model ids are the payload's own (`:305-308`); the phase beside them
    // is the live state's, recomputed from the clock (`:324-327`).
    const openai = textsOf(chipTooltip(quota, "openai"));
    expect(openai).toContain("gpt-5");

    // Half an hour later the same answer counts down from the new reading: no
    // read, no token and no timer is involved, only the next frame.
    now += 30 * 60_000;
    const later = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(chipTooltip(later, "openai"))).toContain("Next change in 30m");
    expect(textsOf(chipTooltip(later, "openai"))).not.toContain("Next change in 1h");

    const provider: TemporalProviderStatus = {
      providerId: "zai",
      providerLabel: "Z.ai",
      discovered: true,
      phase: "peak",
      models: [
        {
          modelId: "glm-4.6",
          state: "peak",
          intervals: [],
          weekly: {
            timeZone: "UTC",
            utcOffsetMinutes: 0,
            basePhase: "offpeak",
            windows: [
              {
                days: ["mon", "tue", "wed", "thu", "fri"],
                startMinute: 300,
                endMinute: 780,
                phase: "peak",
              },
            ],
          },
        },
      ],
      holidays: [
        {
          jurisdiction: "US",
          id: "thanksgiving",
          localStart: "2023-11-20",
          localEnd: "2023-11-22",
          startMs: Date.UTC(2023, 10, 20),
          endMs: Date.UTC(2023, 10, 22),
        },
      ],
    };
    const scheduled = createHarness(
      {},
      {},
      {
        quota: {
          temporal: {
            generatedAtMs: 1_700_000_000_000,
            snapshot: { revision: "pinned-1", generatedAtMs: 1_700_000_000_000 },
            providers: [provider],
          },
        },
      },
    );
    const texts = textsOf(chipTooltip(await renderPanelSettled(scheduled), "zai"));
    // 1.4.0's weekly line is `"{phase}: {days} · {ranges}"` (`:246-248`), and the
    // range is the Intl-free form's own (`src/shared/date-format.ts:176-179`).
    expect(texts).toContain("Peak: Mon–Fri · 5:00–13:00");
    // `:406` names which of the two holiday titles applies, and the value is the
    // holiday's own dates (`:558-568`).
    expect(texts).toContain("Next Holiday:");
    expect(texts).toContain("20/11/2023–21/11/2023");
  });

  it("groups a chip by the phase at the render, not the server's evaluation", async () => {
    const instant = 1_700_000_000_000;
    let now = instant;
    const provider: TemporalProviderStatus = {
      providerId: "openai",
      providerLabel: "OpenAI",
      discovered: true,
      // The server evaluated this at `generatedAtMs`; the strip must draw the
      // phase the exact windows give at the render's clock
      // (`temporal-status.tsx:471`, `:432`).
      phase: "peak",
      models: [
        {
          modelId: "gpt-5",
          state: "peak",
          intervals: [
            { startMs: instant, endMs: instant + 3_600_000, phase: "peak" },
            { startMs: instant + 3_600_000, endMs: instant + 7_200_000, phase: "offpeak" },
          ],
        },
      ],
      holidays: [],
    };
    const harness = createHarness(
      {},
      {},
      {
        clock: { now: () => now },
        quota: {
          temporal: {
            generatedAtMs: instant,
            snapshot: { revision: "pinned-1", generatedAtMs: instant },
            providers: [provider],
          },
        },
      },
    );

    const before = await renderPanelSettled(harness);
    expect(stripGroupKeys(before)).toEqual(["temporal-group-peak"]);
    chipNamed(before, "OpenAI: Peak. Show peak and off-peak details.");

    // The window crosses into the next window: the same answer, the same read
    // and no timer, yet the chip moves to the group the clock now names.
    now = instant + 3_600_000;
    const after = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(stripGroupKeys(after)).toEqual(["temporal-group-offpeak"]);
    chipNamed(after, "OpenAI: Off-peak. Show peak and off-peak details.");
  });
});
