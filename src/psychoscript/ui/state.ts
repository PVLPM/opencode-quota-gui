/**
 * The window's view state and its reads.
 *
 * Two rules shape this module. Reads are invalidation-driven, never polled: a
 * read starts when the topics it covers moved since the last one, its per-key
 * cache keeps everything a frame asked for (so a frame can never make the next
 * one ask again), and a settle asks the window to draw again instead of a timer
 * asking the server again. And the state a view keeps — the dimension it groups
 * by, the order it ranks in, which rows are open, the outcome of the last write —
 * lives here, in the setup closure that outlives every mount, so closing and
 * reopening the panel shows the same view instead of a fresh one. The place the
 * panel stands in, and the two ranges its routes are read by, are `./router.ts`.
 */
import type {
  AnalyticsDimension,
  AnalyticsGroupSnapshot,
  DashboardHealth,
  HomeSnapshot,
  JsonValue,
  ProjectSnapshot,
  QuotaSnapshot,
  SessionSnapshot,
  SettingsSnapshot,
} from "../../contracts/dashboard.js";
import type { RangeKey } from "../../contracts/ranges.js";
import type { UsageActivitySnapshot, UsageRangeKey, UsageSnapshot } from "../../contracts/usage.js";
import type { BreakdownSort } from "../../ui/model-analytics.js";
import { DEFAULT_SORT_MODE, type SortMode } from "../../ui/sorting.js";
import type { GuiData } from "../data/index.js";
import type { ReadFailure, ReadOutcome } from "../data/rpc.js";
import type { DataReadTopic, DataTokens } from "../data/tokens.js";

/** How far a read has come. `ready` with data is the only presentable state. */
export type ReadStatus = "idle" | "loading" | "ready" | "failed";

export interface TopicRead<Result> {
  status(): ReadStatus;
  /** The last successful answer; kept while a newer attempt is in flight. */
  data(): Result | undefined;
  /** The last attempt's failure, cleared by the next success. */
  failure(): ReadFailure | undefined;
  /**
   * The reconnect generation the last accepted answer belongs to.
   *
   * 1.4.0 kept the same number per read and per settings query: a value older
   * than the window's current reconnect epoch is what kept "Data may be stale"
   * up between the stream's return and the fresh numbers
   * (`74e8fcfd:src/ui/view-model.ts:233-241`, `src/ui/routes.tsx:143-155`,
   * `src/native/panel-state.ts:260-261`).
   */
  fresh(): number;
  /**
   * Whether a newer attempt is in flight over an answer already on screen.
   *
   * It is the state v1.4.0's queries called "refreshing": the read keeps
   * drawing its last answer while the next one is on its way, so the value is
   * not the loading frame and not a failure (`74e8fcfd:src/ui/routes.tsx:607-611`).
   * A read before its first answer is loading, never refreshing.
   */
  refreshing(): boolean;
  /**
   * Starts a read when the covered topics moved since the last one. Cheap and
   * synchronous: a render calls it every frame.
   */
  ensure(): void;
  /** Forces the next `ensure` to read again. */
  restart(): void;
  /**
   * Asks again unless a request is already on its way, which is joined with no
   * follow-up read.
   *
   * 1.4.0's `refreshHealth` behaved this way: a visible re-entry, a reconnect
   * or Retry that arrived during a read added no second request, while one
   * that arrived with the read at rest refreshed it
   * (`74e8fcfd:src/native/panel-state.ts:138-151`).
   */
  refresh(): void;
  /**
   * Drops a request nothing draws any more, without waiting for its answer.
   *
   * It is what a route change does to the reads the place the panel left behind
   * was still waiting for: the answer is not the next route's to draw, so its
   * settle finds a newer request and neither draws nor asks for a redraw. A read
   * that had already answered keeps that answer — the last one is what it shows
   * meanwhile — and only the topics the dropped request covered are forgotten,
   * so the route coming back reads again; one that had never answered is idle
   * again for the frame that draws it next.
   */
  abandon(): void;
  /** A `view.Memo` version covering the read's topics and its own attempts. */
  version(): string;
}

interface TopicReadOptions<Result> {
  readonly tokens: DataTokens;
  /**
   * The topics that invalidate this read.
   *
   * A function is a read whose coverage follows what is drawn: 1.4.0 mounted its
   * route queries with the route, so an event invalidated a route's answer only
   * while that route was the one on screen (`74e8fcfd:src/ui/routes.tsx:666-671`,
   * `74e8fcfd:src/native/panel-state.ts:153-172`). `ensure` and `version` ask it
   * on every call, so the frame after a route change already covers the new
   * route's topics.
   */
  readonly topics: readonly DataReadTopic[] | (() => readonly DataReadTopic[]);
  /**
   * The server generation this read belongs to. An answer from another one is
   * not this window's to draw: another server produced it, and the request that
   * carried it outlived the switch.
   */
  readonly epoch: () => number;
  /**
   * The reconnect generation a request belongs to. A request that started
   * before a reconnect cannot clear the stale mark a later frame draws; only a
   * read started under the current generation can.
   */
  readonly freshEpoch?: () => number;
  readonly load: () => Promise<ReadOutcome<Result>>;
  /** Asks the window to draw again once the read settles. */
  readonly fire: () => void;
}

export function createTopicRead<Result>(options: TopicReadOptions<Result>): TopicRead<Result> {
  let status: ReadStatus = "idle";
  let data: Result | undefined;
  let failure: ReadFailure | undefined;
  /** Bumped by every settle and every forced restart, so a memo rebuilds. */
  let attempts = 0;
  let inFlight = false;
  /** The epoch the request in flight was started under. */
  let inFlightEpoch: number | undefined;
  /** The reconnect generation the request in flight was started under. */
  let inFlightFresh: number | undefined;
  /** The epoch the last accepted settle landed under. */
  let settledEpoch: number | undefined;
  /** Identifies the newest request, so a replaced one's settle is not read. */
  let request = 0;
  /**
   * The token counts the last request covered, one per topic.
   *
   * A read is current for the topics it is asked for when every one of them is
   * still at the count it was read at; a topic the request never covered is
   * absent and reads as uncovered. Coverage therefore grows and shrinks with the
   * topic set without asking again for what it already holds — a route that adds
   * a topic re-reads, one that drops a topic does not.
   */
  let coveredBy: ReadonlyMap<DataReadTopic, number> | undefined;
  /** The epoch and reconnect generation that coverage was recorded under. */
  let coveredEpoch: number | undefined;
  let coveredFresh: number | undefined;
  /** The reconnect generation the last accepted settle started under. */
  let fresh = 0;

  /** The topics the read covers right now; a fixed array is its own answer. */
  const topics = (): readonly DataReadTopic[] =>
    typeof options.topics === "function" ? options.topics() : options.topics;

  /** Whether the last request already covers these topics at these generations. */
  function covers(wanted: readonly DataReadTopic[], epoch: number, freshEpoch: number): boolean {
    if (coveredBy === undefined || coveredEpoch !== epoch || coveredFresh !== freshEpoch) {
      return false;
    }
    const covered = coveredBy;
    return wanted.every((topic) => covered.get(topic) === options.tokens.count(topic));
  }

  /** Whether what the read holds came from the server answering now. */
  function settled(): boolean {
    return settledEpoch !== undefined && settledEpoch === options.epoch();
  }

  /** Whether a request for the server answering now is in flight. */
  function requesting(): boolean {
    return inFlight && inFlightEpoch === options.epoch();
  }

  return {
    // What a read holds is only drawable while it belongs to the current
    // server: after a switch the previous answer is another server's, and the
    // tab says it is reading rather than showing it.
    status: () => (settled() ? status : requesting() ? "loading" : "idle"),
    data: () => (settled() ? data : undefined),
    failure: () => (settled() ? failure : undefined),

    fresh: () => fresh,

    // An answer on screen plus a request for this server on its way: the value
    // stays drawn and is being updated, which is not the loading frame.
    refreshing: () => settled() && requesting(),

    ensure() {
      const epoch = options.epoch();
      const freshEpoch = options.freshEpoch?.() ?? 0;
      // A request from another server is not in flight here: it can never land
      // for this one, so it does not hold the read back. Nor does one that
      // started before the last reconnect: it cannot clear that generation's
      // stale mark, so a read that can starts beside it and replaces it.
      if (inFlight && inFlightEpoch === epoch && inFlightFresh === freshEpoch) return;
      // The epoch and the reconnect generation are part of what was covered: a
      // read started for another server is not an answer to this one, whatever
      // the tokens say, and one that predates a reconnect cannot clear the stale
      // mark a later frame draws.
      const wanted = topics();
      if (covers(wanted, epoch, freshEpoch)) return;
      coveredBy = new Map(wanted.map((topic) => [topic, options.tokens.count(topic)]));
      coveredEpoch = epoch;
      coveredFresh = freshEpoch;
      inFlight = true;
      inFlightEpoch = epoch;
      inFlightFresh = freshEpoch;
      request += 1;
      const mine = request;
      if (!settled()) status = "loading";
      void options.load().then(
        (outcome) => {
          // A settle from another server, or from a request a newer one
          // replaced, describes a window that no longer exists.
          if (mine !== request || epoch !== options.epoch()) return;
          inFlight = false;
          inFlightEpoch = undefined;
          inFlightFresh = undefined;
          settledEpoch = epoch;
          attempts += 1;
          // `=== false`, not `!outcome.ok`: the Psychoscript project is not
          // strict, and only an explicit comparison narrows the union.
          if (outcome.ok === false) {
            failure = outcome.error;
            status = "failed";
          } else {
            data = outcome.data;
            failure = undefined;
            // Only an answer that landed anchors the reconnect rule: 1.4.0's
            // fresh epoch moved when the query applied, not when it failed
            // (`74e8fcfd:src/ui/routes.tsx:392-396`,
            // `74e8fcfd:src/native/panel-state.ts:132-134`).
            fresh = freshEpoch;
            status = "ready";
          }
          try {
            options.fire();
          } catch {
            // A redraw the window has gone away from is not this read's error,
            // and a throw here would be an unobserved rejection.
          }
        },
        () => {
          if (mine !== request || epoch !== options.epoch()) return;
          inFlight = false;
          inFlightEpoch = undefined;
          inFlightFresh = undefined;
          settledEpoch = epoch;
          attempts += 1;
          failure = {
            kind: "unreachable",
            status: 0,
            message: "The read failed before it answered.",
          };
          status = "failed";
          try {
            options.fire();
          } catch {
            // As above: one late redraw never outlives the window.
          }
        },
      );
    },

    restart() {
      attempts += 1;
      coveredBy = undefined;
    },

    refresh() {
      const epoch = options.epoch();
      const generation = options.freshEpoch?.() ?? 0;
      // A request `ensure` would join is the whole read: dropping its coverage
      // here would make the frame after it settles ask a second time even
      // though this refresh was already answered.
      if (inFlight && inFlightEpoch === epoch && inFlightFresh === generation) return;
      attempts += 1;
      coveredBy = undefined;
    },

    abandon() {
      // Nothing in flight is nothing to drop.
      if (!inFlight) return;
      // The generation is the whole abort this seam has. `Server.RpcAsync` takes
      // no signal (`opencode.d.ts:9887`, `ServerRequestOptions` `:8253-8273`), so
      // a request already sent cannot be called back; a newer generation is what
      // makes its answer unreadable when it lands, so it neither stores nor
      // asks for a redraw.
      request += 1;
      inFlight = false;
      inFlightEpoch = undefined;
      inFlightFresh = undefined;
      // The coverage goes with the request it was written for: the topics that
      // started it are still ahead of the answer under them, so keeping the
      // counts it recorded would make the next `ensure` believe the dropped
      // request answered them, and the route would come back to the
      // pre-invalidation answer with nothing asking again. `restart()` above
      // drops the same coverage for the same reason.
      coveredBy = undefined;
      // The answer itself stays: a read that has answered goes on drawing its
      // last one while the route is away, and the frame that draws it next asks
      // again beside it. A read that has never answered drops the state it never
      // reached as well, so that frame says it is reading rather than anything
      // else.
      if (settled()) return;
      status = "idle";
    },

    version() {
      return `${options.tokens.version(topics())}#${attempts}`;
    },
  };
}

/**
 * The dimensions a grouped analytics answer splits the same steps by, in the
 * control's order. They are the contract's own two values: a provider groups
 * the models billed to it and a model groups the providers that billed it.
 */
export const ANALYTICS_DIMENSIONS = [
  "provider",
  "model",
] as const satisfies readonly AnalyticsDimension[];
export const DIMENSION_TITLES: Readonly<Record<AnalyticsDimension, string>> = Object.freeze({
  provider: "Provider",
  model: "Model",
});
/** The dimension the panel opens on: the old dashboard's own default route. */
export const DEFAULT_DIMENSION: AnalyticsDimension = "provider";

/** How a ranking orders one level. Cost is the old dashboard's own default. */
export const BREAKDOWN_SORTS: readonly BreakdownSort[] = ["cost", "tokens"];
export const SORT_TITLES: Readonly<Record<BreakdownSort, string>> = Object.freeze({
  cost: "Cost",
  tokens: "Tokens",
});

/** The outcome of the last settings or visibility write. */
export interface WriteState {
  status: "idle" | "saving" | "failed";
  message?: string;
}

/** Everything a view keeps between two mounts, for the window's lifetime. */
export interface ViewState {
  /** The dimension the Analytics tab groups the same steps by. */
  dimension: AnalyticsDimension;
  /** How the Analytics and Models rankings order one level. */
  sort: BreakdownSort;
  /**
   * The order the Analytics tab's projects list uses.
   *
   * v1.4.0's own default and vocabulary: `"activity"` until the reader picks
   * otherwise (`74e8fcfd:src/ui/views/home.tsx:128`, `src/ui/sorting.ts:12`).
   */
  projectSort: SortMode;
  /**
   * The Analytics chart's transient project emphasis, source by source.
   *
   * v1.4.0 kept five signals (`74e8fcfd:src/ui/views/home.tsx:133-150`): a row's
   * pointer and focus, the chart hit's pointer and focus, and the id that
   * bridges the hand-off between them. Contract 1.21 reports no focus for a
   * node (`opencode.d.ts:767-999`), so the two focus sources cannot be carried;
   * what remains is the row's pointer, the chart's pointer, and the retained id
   * that keeps the selection across the gap between them.
   */
  projectPointer?: string;
  projectChart?: string;
  projectRetained?: string;
  /** Row keys whose detail lines are open. */
  expanded: Record<string, true>;
  /**
   * The provider whose peak/off-peak detail the Quota topbar has pinned open.
   *
   * One key, because 1.4.0's disclosures closed the one that was already open
   * when another opened (`74e8fcfd:src/ui/components/interactive-popover.tsx:155-166`),
   * and it lives here because a render cannot hold state that has to outlive the
   * frame that drew the press (`opencode.d.ts:419-433`).
   */
  temporalOpen?: string;
  write: WriteState;
  /**
   * Bumped by every change to this state. A memo rebuilds only when its version
   * string changes, and a read's version says nothing about a row opening or a
   * write failing twice with a different message, so this is the one part of a
   * version that covers what the view itself changed.
   */
  revision: number;
}

/**
 * The project the Analytics chart draws a composition for.
 *
 * v1.4.0's order (`74e8fcfd:src/ui/views/home.tsx:145-150`): a live source
 * first, then the id the hand-off retained. The focus arms it named between the
 * pointer arms are absent because the host reports no focus.
 */
export function selectedProjectId(state: ViewState): string | undefined {
  return state.projectPointer ?? state.projectChart ?? state.projectRetained;
}

/**
 * The project a row is drawn highlighted for.
 *
 * v1.4.0 answered this only while the composition existed, and from the live
 * sources alone (`74e8fcfd:src/ui/views/home.tsx:159-162`): the retained id is a
 * bridge, never a highlight of its own.
 */
export function highlightedProjectId(state: ViewState): string | undefined {
  return state.projectPointer ?? state.projectChart;
}

export function createViewState(): ViewState {
  return {
    dimension: DEFAULT_DIMENSION,
    sort: "cost",
    projectSort: DEFAULT_SORT_MODE,
    expanded: {},
    write: { status: "idle" },
    revision: 0,
  };
}

/** The window's reads, one per unit a view draws. */
export interface SurfaceReads {
  /** The server's health answer: the build/contract diagnostic 1.4.0's topbar drew. */
  readonly health: TopicRead<DashboardHealth>;
  /** The session header's mark strip: providers and their peak/off-peak state. */
  readonly quota: TopicRead<QuotaSnapshot>;
  /** The panel's body: quota cards, the range's usage and its projects. */
  readonly home: TopicRead<HomeSnapshot>;
  /** Display settings and the visibility lists a toggle writes back. */
  readonly settings: TopicRead<SettingsSnapshot>;
  /** The Analytics and Models rankings: one grouped query per dimension. */
  groups(dimension: AnalyticsDimension): TopicRead<AnalyticsGroupSnapshot>;
  /** One project's roots and its usage, when the drilldown opens it. */
  project(projectId: string): TopicRead<ProjectSnapshot>;
  /** One session's own token totals, for the composer pill and the drilldown. */
  session(sessionId: string): TopicRead<SessionSnapshot>;
  /** The drilldown's recorded activity, for the whole range. */
  readonly usageActivity: TopicRead<UsageActivitySnapshot>;
  /**
   * The Usage tab's stored quota history, over that tab's own range.
   *
   * It is not the Analytics `RangeKey` read above: 1.4.0 kept a `UsageRangeKey`
   * on the Usage route and read `client.usage({ range })` for it
   * (`74e8fcfd:src/ui/routes.tsx:487`), so switching the history range is not
   * switching the analytics one. The cache is keyed by that range, so a range
   * the window has already drawn is kept.
   */
  usage(range: UsageRangeKey): TopicRead<UsageSnapshot>;
  /**
   * The Usage tab's recorded activity, for the same range (D13).
   *
   * It is a second read, never the drilldown's own above: that answer follows
   * session activity alone, while the Usage tab's also follows a local history
   * write, which the drilldown never shows (`74e8fcfd:src/ui/routes.tsx:494`,
   * `:565-575`).
   */
  usageActivityFor(range: UsageRangeKey): TopicRead<UsageActivitySnapshot>;
  /**
   * Re-reads every answer scoped to the range: the panel's, both grouped
   * dimensions, the drilldown's project and its activity.
   */
  restartRange(): void;
  /** Re-reads the Usage tab's two answers: that tab's range moved. */
  restartUsageRange(): void;
}
/**
 * The read for one key: created on first use, then reused, so switching back and
 * forth between two dimensions, projects or sessions re-reads neither.
 *
 * Nothing is evicted. A cap here was a request loop rather than a bound: every
 * composer pill and the panel's own drilldown ask for their session in every
 * frame, so with three distinct ids a two-entry cache dropped one per frame and
 * recreated it in the next — a fresh read is idle, its `ensure` requests again,
 * and the settle draws again, which is a poll the owner's rule forbids. The map
 * is cleared when the server changes instead, which is the only event that makes
 * a cached read useless, and otherwise grows with what the window actually
 * looked at.
 */
function cachedRead<Result>(
  cache: Map<string, TopicRead<Result>>,
  key: string,
  create: () => TopicRead<Result>,
): TopicRead<Result> {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const created = create();
  cache.set(key, created);
  return created;
}

/**
 * The reads a window shares. They are created once and reused by every render,
 * so a strip frame and a panel frame that need quota ask for it once. `range`
 * is read when the request is made, so a range switch re-reads the same seam.
 *
 * Every read carries the window's server epoch, so an answer that a switch
 * overtook is dropped instead of drawn (see `epoch.ts`). The per-key caches are
 * emptied when the epoch moves: the answers they hold are the previous server's,
 * and the reads themselves start from nothing rather than from another server's
 * totals.
 */
export function createSurfaceReads(
  data: GuiData,
  fire: () => void,
  range: () => RangeKey,
  /**
   * Whether the Analytics tab is the route drawn right now.
   *
   * The home answer's projects are session activity, but only that tab draws
   * them; 1.4.0 mounted its home read with the route, so a session-activity
   * event re-read the answer on that route and on no other
   * (`74e8fcfd:src/ui/routes.tsx:666-671`,
   * `74e8fcfd:src/native/panel-state.ts:153-172`). The chrome's status line draws
   * the same answer everywhere, which is why the topic is added rather than the
   * read being split: one answer, one request, and activity covered exactly
   * where the projects are drawn.
   */
  analyticsDrawn: () => boolean,
): SurfaceReads {
  const epoch = () => data.epoch.current();
  /**
   * The reconnect generation, read when a request starts and remembered when it
   * lands: 1.4.0's fresh epoch per read (`74e8fcfd:src/ui/routes.tsx:143-155`).
   */
  const freshEpoch = () => data.reconnectEpoch();
  const sessions = new Map<string, TopicRead<SessionSnapshot>>();
  const groups = new Map<string, TopicRead<AnalyticsGroupSnapshot>>();
  const projects = new Map<string, TopicRead<ProjectSnapshot>>();
  /** The Usage tab's answers, keyed by that tab's own range. */
  const usages = new Map<string, TopicRead<UsageSnapshot>>();
  const usageActivities = new Map<string, TopicRead<UsageActivitySnapshot>>();
  /** The epoch the caches above were filled under. */
  let cachedEpoch = epoch();
  /** Empties the per-key caches when the window answers from another server. */
  function sweep(): void {
    const current = epoch();
    if (current === cachedEpoch) return;
    cachedEpoch = current;
    groups.clear();
    projects.clear();
    sessions.clear();
    usages.clear();
    usageActivities.clear();
  }
  const home = createTopicRead<HomeSnapshot>({
    tokens: data.tokens,
    epoch,
    freshEpoch,
    // The Analytics tab draws this answer's usage chart and projects, so while
    // that tab is drawn the projects follow session activity: 1.4.0 bumped its
    // route's reload token on every event that was neither `settings.changed`
    // nor `quota.changed`, and that token re-ran the home read
    // (`74e8fcfd:src/native/panel-state.ts:153-172`,
    // `74e8fcfd:src/ui/routes.tsx:666-671`, `:718-722`). Activity events bump
    // `analytics` (`../data/tokens.ts:36`), which is the topic this read takes
    // for them; off that tab the topic is absent, because the status line's copy
    // of this answer has no projects in it and a re-read would draw nothing new.
    // The range's usage still follows `usage`, which `quota.changed` and
    // `settings.changed` bump, on every route.
    topics: () =>
      analyticsDrawn()
        ? ["quota", "usage", "settings", "analytics"]
        : ["quota", "usage", "settings"],
    fire,
    load: () => data.reads.read<HomeSnapshot>("home", { range: range() }),
  });
  const usageActivity = createTopicRead<UsageActivitySnapshot>({
    tokens: data.tokens,
    epoch,
    freshEpoch,
    // Recorded activity is session activity, never quota: `drilldown` moves
    // with every event that bumps `analytics`, and the drilldown is the one
    // view that draws this answer.
    topics: ["drilldown"],
    fire,
    load: () => data.reads.read<UsageActivitySnapshot>("usageActivity", { range: range() }),
  });

  return {
    health: createTopicRead<DashboardHealth>({
      tokens: data.tokens,
      epoch,
      freshEpoch,
      // No invalidation topic: 1.4.0 refreshed health when the tab became
      // visible, on a reconnect and on retry, never on a dashboard event
      // (`74e8fcfd:src/native/panel-state.ts:206-215`, `:235-240`, `:285-288`).
      topics: [],
      fire,
      load: () => data.reads.read<DashboardHealth>("health"),
    }),
    quota: createTopicRead<QuotaSnapshot>({
      tokens: data.tokens,
      epoch,
      freshEpoch,
      topics: ["quota"],
      fire,
      load: () => data.reads.read<QuotaSnapshot>("quota"),
    }),
    home,
    settings: createTopicRead<SettingsSnapshot>({
      tokens: data.tokens,
      epoch,
      freshEpoch,
      topics: ["settings"],
      fire,
      load: () => data.reads.read<SettingsSnapshot>("settings"),
    }),
    groups: (dimension) => {
      sweep();
      return cachedRead(groups, dimension, () =>
        createTopicRead<AnalyticsGroupSnapshot>({
          tokens: data.tokens,
          epoch,
          freshEpoch,
          // A grouped answer is session activity, never quota.
          topics: ["analytics"],
          fire,
          load: () =>
            data.reads.read<AnalyticsGroupSnapshot>("groups", { range: range(), dimension }),
        }),
      );
    },
    project: (projectId) => {
      sweep();
      return cachedRead(projects, projectId, () =>
        createTopicRead<ProjectSnapshot>({
          tokens: data.tokens,
          epoch,
          freshEpoch,
          topics: ["drilldown"],
          fire,
          load: () => data.reads.read<ProjectSnapshot>("project", { projectId, range: range() }),
        }),
      );
    },
    session: (sessionId) => {
      sweep();
      return cachedRead(sessions, sessionId, () =>
        createTopicRead<SessionSnapshot>({
          tokens: data.tokens,
          epoch,
          freshEpoch,
          topics: ["usage", "analytics", "drilldown"],
          fire,
          load: () => data.reads.read<SessionSnapshot>("session", { sessionId }),
        }),
      );
    },
    usageActivity,
    usage: (range) => {
      sweep();
      return cachedRead(usages, range, () =>
        createTopicRead<UsageSnapshot>({
          tokens: data.tokens,
          epoch,
          freshEpoch,
          // 1.4.0 re-read the charts' own payload on a settings write, on every
          // quota invalidation — a local history write included — and on a
          // reconnect, and never on session activity
          // (`74e8fcfd:src/native/panel-state.ts:153-172`).
          topics: ["quota", "usage", "history", "settings"],
          fire,
          load: () => data.reads.read<UsageSnapshot>("usage", { range }),
        }),
      );
    },
    usageActivityFor: (range) => {
      sweep();
      return cachedRead(usageActivities, range, () =>
        createTopicRead<UsageActivitySnapshot>({
          tokens: data.tokens,
          epoch,
          freshEpoch,
          // The tab's enrichment follows the analytics generation and the
          // local history writes, which `history` marks apart from every other
          // quota invalidation (`74e8fcfd:src/native/panel-state.ts:170-171`,
          // `:165`). `drilldown` is session activity, as it is for the
          // drilldown's own answer.
          topics: ["drilldown", "history"],
          fire,
          load: () => data.reads.read<UsageActivitySnapshot>("usageActivity", { range }),
        }),
      );
    },
    restartRange() {
      // The range is read inside every request, so a new range has to ask
      // again: the cached reads are restarted in place, never discarded.
      home.restart();
      for (const read of [groups, projects]) {
        for (const entry of read.values()) entry.restart();
      }
      usageActivity.restart();
    },
    restartUsageRange() {
      // Same rule, for the tab that owns its own range: these two families and
      // nothing the Analytics range scopes.
      for (const read of [usages, usageActivities]) {
        for (const entry of read.values()) entry.restart();
      }
    },
  };
}

/** One settings patch, as the RPC takes it. */
export type SettingsPatch = Record<string, JsonValue>;
