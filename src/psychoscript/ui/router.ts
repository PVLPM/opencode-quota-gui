/**
 * The panel's place, the walk back out of it, and the two ranges it keeps.
 *
 * v1.4.0's Desktop panel had no address bar and kept no history: a route was
 * window-local presentation state, parsed with the shared routing contract so
 * the same links, breadcrumbs and range rules stayed meaningful
 * (`74e8fcfd:src/native/navigation.ts:4-24`). This module is that place in
 * native form — one route, the drilldown walk back that 1.4.0 drew as
 * breadcrumbs, and the two range vocabularies the routes are scoped by. Nothing
 * here draws: `panel.ts` renders from the route, and `createRouteReads` below is
 * the one place that decides what a drawn route asks the server for.
 *
 * The two ranges are separate on purpose, and 1.4.0 kept them apart twice over.
 * Analytics, Models and both detail pages share one `RangeKey`
 * (`74e8fcfd:src/ui/routing.ts:206-215`), while Usage owns a `UsageRangeKey` that
 * lives on its own route (`:20`) and is parsed from the same `range` query
 * without ever rewriting the remembered Analytics range (`:98-107`) — selecting
 * a history range is not selecting an analytics one.
 */
import type { AnalyticsDimension, AnalyticsEntityIdentity } from "../../contracts/dashboard.js";
import { DEFAULT_RANGE_KEY, type RangeKey } from "../../contracts/ranges.js";
import type { UsageRangeKey } from "../../contracts/usage.js";
import type { SurfaceReads, TopicRead } from "./state.js";

/**
 * The range the panel opens on: `DEFAULT_RANGE_KEY`, which is what 1.4.0's
 * window started with (`74e8fcfd:src/native/navigation.ts:13-15`).
 */
const DEFAULT_RANGE: RangeKey = DEFAULT_RANGE_KEY;

/**
 * The usage range a route opens on.
 *
 * 1.4.0 parsed `/usage` with `isUsageRangeKey(requested) ? requested : "current"`
 * (`74e8fcfd:src/ui/routing.ts:106`), and its own Quota|Usage tabs fell back to
 * the same key (`74e8fcfd:src/ui/components/analytics-tabs.tsx:88-91`).
 */
const DEFAULT_USAGE_RANGE: UsageRangeKey = "current";

/**
 * Where the panel stands.
 *
 * The names and the ids are 1.4.0's own route set (`74e8fcfd:src/ui/routing.ts:17-29`),
 * minus the two arms this panel never had: 1.4.0's `home` is the Quota tab here,
 * and `not-found` only existed because a browser could be handed a path. Its
 * `settings` arm was the standalone web dashboard's — the Desktop gear opened the
 * host's settings page instead (`74e8fcfd:src/native/panel.tsx:283-291`).
 */
export type Route =
  /** The Quota tab: the quota answer's cards. */
  | { readonly name: "quota" }
  /** The Usage tab, with the history range it reads (`74e8fcfd:src/ui/routing.ts:19-20`). */
  | { readonly name: "usage"; readonly usageRange: UsageRangeKey }
  /** The Analytics tab at its first level: the grouped answer and its projects. */
  | { readonly name: "analytics" }
  /**
   * The Models tab.
   *
   * 1.4.0 carried its grouping on this route (`routing.ts:22`, `:112-114`); this
   * panel's Models tab ranks one fixed dimension and offers an order instead,
   * which is the tab's own control rather than a place. The grouping returns
   * with the Models rework.
   */
  | { readonly name: "models" }
  /** One model's detail page. W5 draws it; no control reaches it yet. */
  | { readonly name: "model"; readonly identity: AnalyticsEntityIdentity }
  /** One provider's detail page. W5 draws it; no control reaches it yet. */
  | { readonly name: "provider"; readonly identity: AnalyticsEntityIdentity }
  /** One project's level: its usage and the roots under it (`routing.ts:25`). */
  | { readonly name: "project"; readonly projectId: string }
  /**
   * One session's page (`routing.ts:26-27`).
   *
   * `projectId` is the project it was opened from — the level a back press
   * returns to, and the id 1.4.0's breadcrumb linked with
   * (`74e8fcfd:src/ui/views/session.tsx:177-190`). It is absent for a session
   * reached from a link that named only the session; that page then links back to
   * the project its own answer names, as 1.4.0's breadcrumb did
   * (`:182`, `props.snapshot.projectId`).
   *
   * `individual` is held for the individual view: 1.4.0 parsed `?view=individual`
   * into it and drew that session's own analytics instead of a project root's
   * tree chart (`routing.ts:141-144`). No panel control produces the flag yet and
   * nothing reads it — `sessionSection` draws a session the one way — so it
   * travels with the place and waits for the view that will draw it.
   */
  | {
      readonly name: "session";
      readonly sessionId: string;
      readonly projectId?: string;
      readonly individual?: boolean;
    };

/** A route's stable identity, for "is this the same place" and for a version. */
export function routeKey(route: Route): string {
  switch (route.name) {
    case "usage":
      return `usage:${route.usageRange}`;
    case "project":
      return `project:${route.projectId}`;
    case "session":
      return `session:${route.sessionId}${route.individual === true ? ":individual" : ""}${
        route.projectId === undefined ? "" : `:${route.projectId}`
      }`;
    case "model":
      return `model:${identityKey(route.identity)}`;
    case "provider":
      return `provider:${identityKey(route.identity)}`;
    default:
      return route.name;
  }
}

/** One entity identity as a key: 1.4.0's `known` id, or the unknown kind itself. */
function identityKey(identity: AnalyticsEntityIdentity): string {
  return identity.kind === "known" ? identity.id : "unknown";
}

/**
 * The Analytics | Models peer tab a route belongs to, if any.
 *
 * It is 1.4.0's `analyticsTabForRoute` (`74e8fcfd:src/ui/navigation-model.ts:12-18`),
 * arm for arm: the detail pages belong to Models, and the drilldown's two levels
 * belong to Analytics. A route it answers nothing for is in the Quota group.
 */
export function analyticsTabOf(route: Route): "analytics" | "models" | undefined {
  switch (route.name) {
    case "models":
    case "model":
    case "provider":
      return "models";
    case "analytics":
    case "project":
    case "session":
      return "analytics";
    default:
      return undefined;
  }
}

/** Whether a route's data is scoped by the Analytics range (`74e8fcfd:src/ui/routing.ts:206-215`). */
export function routeUsesRange(route: Route): boolean {
  return (
    route.name === "analytics" ||
    route.name === "models" ||
    route.name === "model" ||
    route.name === "provider" ||
    route.name === "project"
  );
}

/** The panel's route, its two ranges, and the walk back along the drilldown. */
export interface Router {
  route(): Route;
  /** The Analytics range: 1.4.0's `Location.range` (`74e8fcfd:src/ui/routing.ts:31-34`). */
  range(): RangeKey;
  /**
   * The Usage tab's own range: the route's, or the one it would open on.
   *
   * Off `/usage`, 1.4.0's tabs carried the current route's `usageRange` and fell
   * back to `current` (`74e8fcfd:src/ui/components/analytics-tabs.tsx:88-91`).
   */
  usageRange(): UsageRangeKey;
  /** Moves with the route and with either range, so a memo can rebuild on it. */
  version(): string;
  /** Goes to `next`; the place the panel already stands in is not a move. */
  open(next: Route): void;
  setRange(next: RangeKey): void;
  /** Changes the Usage route's range. Off that route there is nothing to change. */
  setUsageRange(next: UsageRangeKey): void;
  /** The place a back press walks to, or nothing at the top of the drilldown. */
  backTarget(): Route | undefined;
  /** Walks one level back, as 1.4.0's breadcrumbs did. */
  back(): void;
}

export interface RouterOptions {
  /**
   * Every change to the route or a range: the surface's own revision and
   * redraw, so the frame that draws the new place is the next one.
   */
  readonly touch: () => void;
}

/**
 * The place a back press walks to.
 *
 * 1.4.0's project page opened with an `Analytics › <project>` breadcrumb
 * (`74e8fcfd:src/ui/views/project.tsx:58-64`), and its session page carried the
 * same first crumb and then the project's own
 * (`74e8fcfd:src/ui/views/session.tsx:177-190`). A session link that named only
 * the session has neither a project level to return to nor a snapshot yet, so it
 * has no back target of its own.
 */
function backTargetOf(route: Route): Route | undefined {
  if (route.name === "session") {
    return route.projectId === undefined
      ? undefined
      : { name: "project", projectId: route.projectId };
  }
  if (route.name === "project") return { name: "analytics" };
  return undefined;
}

export function createRouter(options: RouterOptions): Router {
  let route: Route = { name: "quota" };
  let range: RangeKey = DEFAULT_RANGE;

  const open = (next: Route): void => {
    if (routeKey(next) === routeKey(route)) return;
    route = next;
    options.touch();
  };

  return {
    route: () => route,
    range: () => range,
    usageRange: () => (route.name === "usage" ? route.usageRange : DEFAULT_USAGE_RANGE),
    version: () => `${routeKey(route)}|${range}`,

    open,

    setRange(next) {
      if (next === range) return;
      range = next;
      options.touch();
    },

    setUsageRange(next) {
      if (route.name !== "usage" || route.usageRange === next) return;
      route = { name: "usage", usageRange: next };
      options.touch();
    },

    backTarget: () => backTargetOf(route),

    back() {
      const target = backTargetOf(route);
      if (target !== undefined) open(target);
    },
  };
}

/** The dimension the Models tab ranks: models, whatever the Analytics tab groups by. */
export const RANKING_DIMENSION: AnalyticsDimension = "model";

/** What a drawn route asks the server for. */
export interface RouteReads {
  /**
   * Starts the reads the drawn route asks for, once per frame.
   *
   * `visible` is the panel tab's own state (`opencode.d.ts:7404-7411`): v1.4.0
   * gated every route's read on it — `routeEnabled` (`74e8fcfd:src/ui/routes.tsx:158`)
   * opened each route's own effect (`:376`) — so a tab the host is not showing
   * asks for nothing.
   */
  ensure(visible: boolean): void;
  /**
   * The answers the drawn route's own body is built from.
   *
   * A chrome answer is listed only on a route whose body draws it too: the
   * Analytics level's projects list is the home answer's, so that route lists
   * it beside how every route's chrome reads it.
   *
   * It is the same decision `ensure` makes, read rather than acted on: the
   * panel's memo versions the body on it and its topbar asks those answers
   * whether they may be out of date, so neither keeps a list of its own that
   * could come to disagree with what the route actually draws.
   */
  answer(): readonly TopicRead<unknown>[];
  /**
   * The reads the drawn route's body draws but whose freshness it does not report.
   *
   * v1.4.0's Usage route read the shared quota query for its charts' runway
   * (`74e8fcfd:src/ui/routes.tsx:496-512`) and its recorded activity as a second
   * read (`:489-495`), and reported only its own history payload to the shell
   * (`:583-587`), so those answers are started and versioned like the route's
   * own while the stale mark stays the answers above. The panel's memo versions
   * the body on these too, because the runway and the recorded figures they
   * carry are drawn.
   */
  support(): readonly TopicRead<unknown>[];
}

export interface RouteReadsOptions {
  readonly reads: SurfaceReads;
  readonly router: Router;
  /**
   * The dimension the Analytics level groups by. It is the tab's own control
   * rather than a place, so the router does not hold it; the read it picks is
   * still this route's, and swapping it is a route change as far as the reads go.
   */
  readonly dimension: () => AnalyticsDimension;
}

export function createRouteReads(options: RouteReadsOptions): RouteReads {
  const { reads, router } = options;
  /** The range the reads below were last started for. */
  let askedRange: RangeKey | undefined;
  /** The reads the last frame asked for. */
  let live: readonly TopicRead<unknown>[] = [];
  /** Whether the frame before this one was drawn while the tab was visible. */
  let wasVisible = false;

  /** The Usage range the reads below were last started for. */
  let askedUsageRange: UsageRangeKey | undefined;

  /**
   * The answers one route's own body draws.
   *
   * Two further answers belong to the panel's chrome and are drawn on every
   * route: the settings file the masthead's Web mark comes from, and the health
   * answer the build badge reports. `readSet` lists those for every route; they
   * are not repeated here. The home answer is chrome too — the status line
   * reports it on every route — but the Analytics level's projects list also
   * draws it (`panel.ts:646-687`, `:685`), so that route lists it here: the
   * stale mark follows the answer their body actually draws
   * (`panel.ts:1417`).
   */
  function answerSet(): readonly TopicRead<unknown>[] {
    const route = router.route();
    switch (route.name) {
      case "quota":
        return [reads.quota];
      case "analytics":
        // The grouped answer, beside the projects the home answer lists.
        return [reads.groups(options.dimension()), reads.home];
      case "models":
        return [reads.groups(RANKING_DIMENSION)];
      case "project":
        return [reads.project(route.projectId)];
      case "session":
        // The session's own totals, then the recorded activity its page ends with.
        return [reads.session(route.sessionId), reads.usageActivity];
      case "usage":
        // The tab's stored history over its own range
        // (`74e8fcfd:src/ui/routes.tsx:487`). Its recorded activity is drawn
        // too, but its freshness is reported inside the cards rather than to
        // the shell, so it is a support read below.
        return [reads.usage(route.usageRange)];
      default:
        // The two detail pages draw nothing yet.
        return [];
    }
  }

  /**
   * The answers a route's body draws without reporting their freshness.
   *
   * The Usage tab has two. The quota cards its charts project runway from are
   * read on that route directly (`74e8fcfd:src/ui/routes.tsx:496-512`), while its
   * own stale report named the history read alone (`:583-587`). The recorded
   * activity is the same case: 1.4.0's enrichment failure marked the cards and
   * their tooltips, never the shell (`:493-495`, `:605-610`), and it started
   * only once the charts had their own payload (`:574`).
   */
  function supportSet(): readonly TopicRead<unknown>[] {
    const route = router.route();
    if (route.name !== "usage") return [];
    const history = reads.usage(route.usageRange);
    const next: TopicRead<unknown>[] = [reads.quota];
    if (history.data()?.range === route.usageRange) {
      next.push(reads.usageActivityFor(route.usageRange));
    }
    return next;
  }

  /**
   * The reads one route's frame draws: the chrome's three, then the route's own
   * answers and the answers it draws quietly.
   *
   * The home answer can be both — it is the chrome's status line and, on
   * Analytics, the body's own — so the list is deduplicated: coverage grows,
   * the request count does not.
   */
  function readSet(): readonly TopicRead<unknown>[] {
    const next: TopicRead<unknown>[] = [reads.health, reads.home, reads.settings];
    for (const read of [...answerSet(), ...supportSet()]) {
      if (!next.includes(read)) next.push(read);
    }
    return next;
  }

  return {
    ensure(visible) {
      if (!visible) {
        wasVisible = false;
        return;
      }
      // 1.4.0 refreshed health every time the tab became visible, including the
      // first frame (`74e8fcfd:src/native/panel-state.ts:206-215`), but its
      // `refreshHealth` joined a read already on its way with no follow-up
      // (`:138-151`). `refresh` is that rule: a visible re-entry during one
      // read adds no second request once it lands.
      if (!wasVisible) {
        wasVisible = true;
        reads.health.refresh();
      }
      // A new range asks every range-scoped read again. The range is read inside
      // each request, so the cached reads are restarted in place and the `ensure`
      // below is what sends them.
      const range = router.range();
      if (askedRange !== undefined && askedRange !== range) reads.restartRange();
      askedRange = range;

      // The Usage tab's range is a second vocabulary and restarts only that
      // tab's reads (`74e8fcfd:src/ui/routing.ts:98-107`). Off the tab there is
      // nothing to compare: a route it opens falls back to its own default.
      const route = router.route();
      const usageRange = route.name === "usage" ? route.usageRange : undefined;
      if (
        usageRange !== undefined &&
        askedUsageRange !== undefined &&
        askedUsageRange !== usageRange
      ) {
        reads.restartUsageRange();
      }
      askedUsageRange = usageRange;

      const next = readSet();
      // A route change abandons what the place the panel left behind was still
      // waiting for: that answer belongs to a view nothing draws any more.
      for (const read of live) {
        if (!next.includes(read)) read.abandon();
      }
      live = next;
      for (const read of next) read.ensure();
    },

    answer: answerSet,
    support: supportSet,
  };
}
