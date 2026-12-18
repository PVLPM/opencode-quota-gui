import { describe, expect, it } from "vitest";
import type { AnalyticsDimension, AnalyticsEntityIdentity } from "../src/contracts/dashboard.js";
import type { RangeKey } from "../src/contracts/ranges.js";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import type { GuiData } from "../src/psychoscript/data/index.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import {
  analyticsTabOf,
  createRouteReads,
  createRouter,
  RANKING_DIMENSION,
  type Route,
  routeKey,
  routeUsesRange,
} from "../src/psychoscript/ui/router.js";
import { createSurfaceReads } from "../src/psychoscript/ui/state.js";

/**
 * Where the panel stands, and what standing there reads.
 *
 * Two properties v1.4.0 had and this panel keeps, and neither is visible from a
 * single frame:
 *
 * - A route is a place, so the drilldown's levels are routes rather than a
 *   second state beside the tab. The walk back out of one is 1.4.0's breadcrumb
 *   (`74e8fcfd:src/ui/views/session.tsx:177-190`), and it is a walk, not a
 *   history stack: the Desktop window kept no history
 *   (`74e8fcfd:src/native/navigation.ts:4-11`).
 * - A hidden panel reads nothing, and a route change drops the request the place
 *   the panel left was still waiting for. Nothing here is timed: a settle is a
 *   promise the test resolves, and a frame is a call.
 */

type Outcome = { ok: true; data: unknown } | { ok: false; error: unknown };

/** The RPC seam, with every request held open until the test settles it. */
function createReadSeam() {
  const calls: { method: string; input: unknown }[] = [];
  const held: { resolve(outcome: Outcome): void; promise: Promise<Outcome> }[] = [];
  const reads = {
    read(method: string, input?: unknown) {
      calls.push({ method, input });
      let resolve!: (outcome: Outcome) => void;
      const promise = new Promise<Outcome>((settle) => {
        resolve = settle;
      });
      held.push({ resolve, promise });
      return promise;
    },
    watch: () => Promise.resolve({ ok: true, data: { active: true } }),
    failure: () => undefined,
  };
  return {
    reads,
    calls,
    held,
    countOf(method: string): number {
      return calls.filter((call) => call.method === method).length;
    },
    forget(): void {
      calls.length = 0;
    },
    /** Settles the `index`th request ever made, and lets its continuation run. */
    async settle(index: number, data: unknown): Promise<void> {
      const entry = held[index];
      entry.resolve({ ok: true, data });
      await entry.promise;
      // The read's own continuation is a `.then` on that promise.
      await Promise.resolve();
    },
    /** Settles every request ever made, and lets each read's continuation run. */
    async settleAll(data: unknown): Promise<void> {
      const open = [...held];
      held.length = 0;
      for (const entry of open) entry.resolve({ ok: true, data });
      for (const entry of open) await entry.promise;
      await Promise.resolve();
    },
  };
}

/**
 * The panel's own rig: one router over reads that hold every request open, and
 * the route reads wired to both the way `surface.ts` wires them.
 */
function createRig(dimension: AnalyticsDimension = "provider") {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const seam = createReadSeam();
  const data = {
    tokens,
    epoch,
    reads: seam.reads,
    reconnectEpoch: () => 0,
  } as unknown as GuiData;
  let touches = 0;
  let redraws = 0;
  const router = createRouter({
    touch: () => {
      touches += 1;
    },
  });
  const reads = createSurfaceReads(
    data,
    () => {
      redraws += 1;
    },
    () => router.range(),
    // The projects the Analytics tab draws are session activity; the answer is
    // read on every route at the status line, and follows activity only here
    // (`74e8fcfd:src/native/panel-state.ts:153-172`).
    () => router.route().name === "analytics",
  );
  const routeReads = createRouteReads({ reads, router, dimension: () => dimension });
  return {
    router,
    reads,
    routeReads,
    seam,
    touches: () => touches,
    redraws: () => redraws,
  };
}

/* The route ---------------------------------------------------------------- */

describe("the panel's route", () => {
  it("opens on the Quota tab, at 1.4.0's remembered Analytics range", () => {
    const rig = createRig();
    expect(rig.router.route()).toEqual({ name: "quota" });
    // `DEFAULT_RANGE_KEY`, which is what the window started with
    // (`74e8fcfd:src/native/navigation.ts:13-15`, `contracts/ranges.ts:21`).
    expect(rig.router.range()).toBe("7d");
    // `/usage` without a range read `current` (`74e8fcfd:src/ui/routing.ts:106`).
    expect(rig.router.usageRange()).toBe("current");
  });

  it("covers every route 1.4.0's panel had, and reads them as it did", () => {
    const routes: Route[] = [
      { name: "quota" },
      { name: "usage", usageRange: "30d" },
      { name: "analytics" },
      { name: "models" },
      { name: "model", identity: { kind: "known", id: "anthropic/claude" } },
      { name: "provider", identity: { kind: "known", id: "anthropic" } },
      { name: "project", projectId: "proj_1" },
      { name: "session", sessionId: "ses_1" },
      { name: "session", sessionId: "ses_1", individual: true },
    ];
    // Each place is its own key, so no two routes are ever one place.
    expect(new Set(routes.map(routeKey)).size).toBe(routes.length);

    // 1.4.0's `analyticsTabForRoute` (`src/ui/navigation-model.ts:12-18`).
    expect(routes.map(analyticsTabOf)).toEqual([
      undefined,
      undefined,
      "analytics",
      "models",
      "models",
      "models",
      "analytics",
      "analytics",
      "analytics",
    ]);
    // And `routeUsesRange` (`src/ui/routing.ts:206-215`): the two detail pages
    // and the project are range-scoped; quota, usage and the session page are not.
    expect(routes.map(routeUsesRange)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it("is not moved by a press that names the place it already stands in", () => {
    const rig = createRig();
    const version = rig.router.version();
    rig.router.open({ name: "quota" });
    expect(rig.touches()).toBe(0);
    expect(rig.router.version()).toBe(version);
  });

  it("keeps the two ranges apart, and only the Usage route owns its own", () => {
    const rig = createRig();
    rig.router.setRange("30d");
    expect(rig.router.range()).toBe("30d");

    // Off the Usage route there is nothing to change, which is what 1.4.0's own
    // selector being drawn only there came to (`panel.tsx:336-354`).
    rig.router.setUsageRange("7d");
    expect(rig.router.usageRange()).toBe("current");
    expect(rig.router.route()).toEqual({ name: "quota" });

    rig.router.open({ name: "usage", usageRange: "24h" });
    rig.router.setUsageRange("lifetime");
    expect(rig.router.route()).toEqual({ name: "usage", usageRange: "lifetime" });
    // A history range never rewrites the Analytics one (`src/ui/routing.ts:98-107`).
    expect(rig.router.range()).toBe("30d");
  });

  it("walks the drilldown back along 1.4.0's breadcrumbs", () => {
    const rig = createRig();
    rig.router.open({ name: "analytics" });
    expect(rig.router.backTarget()).toBeUndefined();
    rig.router.back();
    expect(rig.router.route()).toEqual({ name: "analytics" });

    rig.router.open({ name: "project", projectId: "proj_1" });
    // The project page's own crumb linked Analytics (`views/project.tsx:58-64`).
    expect(rig.router.backTarget()).toEqual({ name: "analytics" });

    rig.router.open({ name: "session", sessionId: "ses_1", projectId: "proj_1" });
    // The session page's second crumb linked its project (`views/session.tsx:177-190`).
    expect(rig.router.backTarget()).toEqual({ name: "project", projectId: "proj_1" });
    rig.router.back();
    expect(rig.router.route()).toEqual({ name: "project", projectId: "proj_1" });
    rig.router.back();
    expect(rig.router.route()).toEqual({ name: "analytics" });
  });

  it("has no level to return to for a session link that named only the session", () => {
    const rig = createRig();
    rig.router.open({ name: "session", sessionId: "ses_1" });
    // The page links back to the project its own answer names
    // (`74e8fcfd:src/ui/views/session.tsx:182`), which no route carries here yet.
    expect(rig.router.backTarget()).toBeUndefined();
  });
});

/* The reads ---------------------------------------------------------------- */

describe("what a route reads", () => {
  it("asks for nothing at all while the panel is not shown", () => {
    const rig = createRig();
    rig.routeReads.ensure(false);
    expect(rig.seam.calls).toEqual([]);
    expect(rig.reads.quota.status()).toBe("idle");
  });

  it("reads the drawn route's own answers, and only those", async () => {
    const rig = createRig();
    rig.routeReads.ensure(true);
    // Quota's frame: its cards, and the chrome's three answers.
    expect(rig.seam.calls.map((call) => call.method).sort()).toEqual([
      "health",
      "home",
      "quota",
      "settings",
    ]);
    await rig.seam.settleAll({});

    rig.seam.forget();
    rig.router.open({ name: "models" });
    rig.routeReads.ensure(true);
    // The ranking's grouped answer, and nothing else: the chrome's three are
    // already answered, and Analytics' own grouped read is not this route's.
    expect(rig.seam.calls.map((call) => call.method)).toEqual(["groups"]);
    expect((rig.seam.calls[0]?.input as { dimension?: string } | undefined)?.dimension).toBe(
      RANKING_DIMENSION,
    );
  });

  it("starts each route's answer once, and asks again for none it already has", async () => {
    const rig = createRig();
    rig.routeReads.ensure(true);
    await rig.seam.settleAll({});

    // The same frame again, and the frame after it: no request, no redraw.
    rig.seam.forget();
    const redraws = rig.redraws();
    rig.routeReads.ensure(true);
    rig.routeReads.ensure(true);
    expect(rig.seam.calls).toEqual([]);
    expect(rig.redraws()).toBe(redraws);

    // A route it has already answered is answered from the read it kept.
    rig.router.open({ name: "models" });
    rig.routeReads.ensure(true);
    await rig.seam.settleAll({});
    rig.seam.forget();
    rig.router.open({ name: "quota" });
    rig.routeReads.ensure(true);
    expect(rig.seam.calls).toEqual([]);
  });

  it("drops the request the place it left was waiting for", async () => {
    const rig = createRig();
    rig.routeReads.ensure(true);
    const quota = rig.reads.quota;
    expect(quota.status()).toBe("loading");
    // The frame asked for the chrome's three answers, then this route's own.
    expect(rig.seam.calls.map((call) => call.method)).toEqual([
      "health",
      "home",
      "settings",
      "quota",
    ]);

    // The Quota card's answer is still in flight when the panel moves to the
    // drilldown, where nothing draws it.
    rig.router.open({ name: "project", projectId: "proj_1" });
    rig.routeReads.ensure(true);
    expect(quota.status()).toBe("idle");

    // Its answer lands late and is nobody's: it neither draws nor asks for a
    // frame. The chrome's own settles still do.
    const redraws = rig.redraws();
    await rig.seam.settle(3, { cards: [] });
    expect(quota.data()).toBeUndefined();
    expect(quota.status()).toBe("idle");
    expect(quota.failure()).toBeUndefined();
    expect(rig.redraws()).toBe(redraws);
    await rig.seam.settleAll({});
  });

  it("asks again for a range-scoped answer when the range moves, and not for quota", async () => {
    const rig = createRig();
    rig.router.open({ name: "analytics" });
    rig.routeReads.ensure(true);
    await rig.seam.settleAll({});
    rig.seam.forget();

    rig.router.setRange("30d");
    rig.routeReads.ensure(true);
    const asked = rig.seam.calls.map((call) => `${call.method}:${JSON.stringify(call.input)}`);
    expect(asked).toContain('groups:{"range":"30d","dimension":"provider"}');
    // The home answer carries the range's usage, so it is read again too.
    expect(asked).toContain('home:{"range":"30d"}');
    // Quota is not range-scoped, and the tab that draws it is not the one shown.
    expect(rig.seam.countOf("quota")).toBe(0);
    await rig.seam.settleAll({});
  });

  it("asks once for a place a route change interrupted, not twice", async () => {
    const rig = createRig();
    // Quota asks, the panel moves away before the answer lands, and it comes back.
    rig.routeReads.ensure(true);
    rig.router.open({ name: "models" });
    rig.routeReads.ensure(true);
    rig.router.open({ name: "quota" });
    rig.seam.forget();
    rig.routeReads.ensure(true);
    // One request for the place it returned to: the interrupted one was dropped,
    // so this is the first ask that can still be drawn.
    expect(rig.seam.countOf("quota")).toBe(1);
    await rig.seam.settleAll({});
  });
});

/* The identity of a place -------------------------------------------------- */

describe("a route's key", () => {
  it("tells a session's own page from the tree chart of its root", () => {
    const session = { name: "session", sessionId: "ses_1" } as const;
    const individual = { ...session, individual: true } as const;
    expect(routeKey(individual)).not.toBe(routeKey(session));
    // 1.4.0's `?view=individual` was the session's own analytics
    // (`74e8fcfd:src/ui/routing.ts:26-27`).
    expect(routeKey(individual)).toContain("individual");
  });

  it("tells the two entity kinds apart by their own identity", () => {
    const known: AnalyticsEntityIdentity = { kind: "known", id: "anthropic" };
    const other: AnalyticsEntityIdentity = { kind: "known", id: "openai" };
    expect(routeKey({ name: "provider", identity: known })).toBe("provider:anthropic");
    expect(routeKey({ name: "provider", identity: known })).not.toBe(
      routeKey({ name: "provider", identity: other }),
    );
    expect(routeKey({ name: "model", identity: { kind: "unknown" } })).toBe("model:unknown");
  });

  it("keeps one range per vocabulary in its version", () => {
    const rig = createRig();
    rig.router.open({ name: "usage", usageRange: "7d" });
    const before = rig.router.version();
    // The usage range is the route's own, so it moves the version through it.
    rig.router.setUsageRange("24h");
    expect(rig.router.version()).not.toBe(before);
    const rangeBefore: RangeKey = rig.router.range();
    expect(rangeBefore).toBe("7d");
  });
});
