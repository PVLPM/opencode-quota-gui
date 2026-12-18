import { describe, expect, it } from "vitest";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import type { GuiData } from "../src/psychoscript/data/index.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import { createSurfaceReads } from "../src/psychoscript/ui/state.js";

/**
 * The reads a panel and a pill share.
 *
 * Two properties are pinned here, and neither is visible from a render:
 *
 * - A read belongs to the server that answered it. An answer that a switch
 *   overtook is dropped instead of drawn, so a server that rejects or is
 *   unreachable leaves the tab reading or failed rather than showing the server
 *   it replaced.
 * - The per-key cache cannot thrash. Every composer pill asks for its own
 *   session on every frame, so a cache that dropped one entry per frame would
 *   re-create it in the next frame, request it again and settle it again — a
 *   poll by another name. Three ids in one frame therefore cost three requests
 *   once, and none after.
 *
 * Nothing here waits on time: a settle is a promise the test resolves, and a
 * frame is a call.
 */

type Outcome = { ok: true; data: unknown } | { ok: false; error: unknown };

/** The RPC seam, with every request held open until the test settles it. */
function createReads() {
  const calls: { method: string; input: unknown }[] = [];
  const held: {
    resolve(outcome: Outcome): void;
    reject(error: unknown): void;
    promise: Promise<Outcome>;
  }[] = [];
  const reads = {
    read(method: string, input?: unknown) {
      calls.push({ method, input });
      let resolve!: (outcome: Outcome) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<Outcome>((settle, fail) => {
        resolve = settle;
        reject = fail;
      });
      held.push({ resolve, reject, promise });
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
    async settleAll(data: unknown): Promise<void> {
      const open = [...held];
      held.length = 0;
      for (const entry of open) {
        entry.resolve({ ok: true, data });
      }
      for (const entry of open) await entry.promise;
      await Promise.resolve();
    },
    /**
     * Rejects the `index`th request ever made, and lets its continuation run.
     *
     * The read attaches its rejection handler when it starts, so the failure is
     * observed there; the `catch` here is only so this helper can await the same
     * promise without throwing itself.
     */
    async reject(index: number, error: unknown): Promise<void> {
      const entry = held[index];
      entry.reject(error);
      await entry.promise.catch(() => undefined);
      await Promise.resolve();
    },
  };
}

function createRig() {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const readHost = createReads();
  let reconnects = 0;
  let redraws = 0;
  let analyticsDrawn = false;
  const data = {
    tokens,
    epoch,
    reads: readHost.reads,
    reconnectEpoch: () => reconnects,
  } as unknown as GuiData;
  const reads = createSurfaceReads(
    data,
    () => {
      redraws += 1;
    },
    () => "7d",
    () => analyticsDrawn,
  );
  return {
    tokens,
    epoch,
    reads,
    readHost,
    redraws: () => redraws,
    bumpReconnect() {
      reconnects += 1;
    },
    /** The route became, or stopped being, the one that draws the home projects. */
    drawAnalytics(on: boolean) {
      analyticsDrawn = on;
    },
  };
}

const QUOTA_OF_SERVER_A = { provider: "a" };
const QUOTA_OF_SERVER_B = { provider: "b" };

describe("a read across a reconnect", () => {
  it("keeps the answer drawable but stale until a read started after the reconnect lands", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.fresh()).toBe(0);

    // The stream dropped and came back: the old answer is still this server's,
    // so it stays on screen, but it belongs to the previous generation.
    rig.bumpReconnect();
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);
    expect(quota.fresh()).toBe(0);

    // A frame after the reconnect asks again, even though no topic moved. The
    // generation is part of what the request answered.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
    expect(quota.fresh()).toBe(0);

    await rig.readHost.settle(1, QUOTA_OF_SERVER_A);
    expect(quota.fresh()).toBe(1);

    // One read per generation: the frame after the answer asks for nothing.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
  });

  it("starts the post-reconnect read beside one that predates it and drops the older answer", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();
    expect(quota.status()).toBe("loading");

    // The reconnect lands while that request is still open. It cannot clear the
    // new generation's mark, so a frame starts the read that can.
    rig.bumpReconnect();
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);

    await rig.readHost.settle(1, QUOTA_OF_SERVER_B);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(quota.fresh()).toBe(1);

    // The request from before the reconnect answers last and is not drawn.
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(quota.fresh()).toBe(1);
  });
});

describe("a read across a server switch", () => {
  /** Asks under the first server, then switches while the request is open. */
  function switchWithRequestOpen() {
    const rig = createRig();
    const quota = rig.reads.quota;
    expect(quota.status()).toBe("idle");

    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(1);
    expect(quota.status()).toBe("loading");

    // The window now answers from another server: the switch bumps the token
    // and the epoch, and the request for the old server is still in flight.
    rig.epoch.bump();
    rig.tokens.bumpAll();
    expect(quota.data()).toBeUndefined();

    // The next frame asks again — a request from another server never holds the
    // read back — and the new one starts beside it.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
    return { rig, quota };
  }

  it("drops an old answer that lands before the new one", async () => {
    const { rig, quota } = switchWithRequestOpen();

    // The old server finally answers. It is not this window's answer, so
    // neither it nor a redraw of it reaches the tab.
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.data()).toBeUndefined();
    expect(quota.status()).not.toBe("ready");
    expect(rig.redraws()).toBe(0);

    // The new server's answer is the one drawn.
    await rig.readHost.settle(1, QUOTA_OF_SERVER_B);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(quota.status()).toBe("ready");
    expect(rig.redraws()).toBe(1);
  });

  it("drops an old answer that lands after the new one", async () => {
    const { rig, quota } = switchWithRequestOpen();

    await rig.readHost.settle(1, QUOTA_OF_SERVER_B);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(rig.redraws()).toBe(1);

    // The request the switch replaced answers late. Its settle belongs to a
    // request this read no longer runs, so it neither draws nor redraws.
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(rig.redraws()).toBe(1);
  });

  it("says it has nothing for this server instead of drawing the previous one", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;

    quota.ensure();
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.status()).toBe("ready");
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);

    // Nothing has asked again yet: the previous answer is not drawable, and the
    // read says it has nothing for this server instead of showing the other
    // one's quota under this one's header.
    rig.epoch.bump();
    expect(quota.status()).toBe("idle");
    expect(quota.data()).toBeUndefined();
    expect(quota.failure()).toBeUndefined();

    // The epoch alone is enough to ask again: the read knows its answer was
    // another server's, so it does not wait for a token to move.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
    expect(quota.status()).toBe("loading");
  });

  it("ignores a settle from the server the window left", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();

    // The switch arrives while the request is open, and nothing asks again.
    rig.epoch.bump();
    const redraws = rig.redraws();

    // The old server answers. Its settle belongs to another window, so it
    // neither draws nor asks for a redraw: the tab stays in the state that is
    // true of the server in front of the user.
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.data()).toBeUndefined();
    expect(quota.status()).toBe("idle");
    expect(rig.redraws()).toBe(redraws);
  });

  it("reports a load that never answered as unreachable, and clears it on a switch", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();

    // The request rejects instead of answering: there is no quota to draw, and
    // the tab has to say why rather than stay blank.
    await rig.readHost.reject(0, new Error("The window is gone."));
    expect(quota.status()).toBe("failed");
    expect(quota.failure()).toMatchObject({ kind: "unreachable" });
    expect(quota.data()).toBeUndefined();
    // A settle always asks for a frame, and this one carries the sentence.
    expect(rig.redraws()).toBe(1);

    // The failure belongs to the server it happened on: after a switch the tab
    // says it has nothing for this one instead of repeating the previous
    // server's error.
    rig.epoch.bump();
    expect(quota.status()).toBe("idle");
    expect(quota.failure()).toBeUndefined();
  });
});

describe("a read a route change abandons", () => {
  it("drops an in-flight refetch, then reads again when the route comes back", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.status()).toBe("ready");
    expect(rig.redraws()).toBe(1);

    // A token moves while the panel still draws this read: the answer stays
    // drawable and a refetch starts beside it — `status` stays "ready"
    // (`src/psychoscript/ui/state.ts:125`).
    rig.tokens.bumpAll();
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
    expect(quota.status()).toBe("ready");
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);

    // The route moves away, so the refetch nothing draws any more is dropped.
    quota.abandon();
    await rig.readHost.settle(1, QUOTA_OF_SERVER_B);
    // Its answer belongs to no view now: the settle finds a newer generation, so
    // it neither stores the answer nor asks for a redraw.
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);
    expect(quota.status()).toBe("ready");
    expect(rig.redraws()).toBe(1);

    // Coming back asks exactly once. The dropped refetch was the one the token
    // bump started, so the topics it covered went with it
    // (`src/psychoscript/ui/state.ts:189-195`): the pre-invalidation answer is
    // not what the route is served.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(3);
    // Nothing was emptied to ask it: the last answer holds the tab until the new
    // one lands, which is what the route drew while it was away.
    expect(quota.status()).toBe("ready");
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);

    await rig.readHost.settle(2, QUOTA_OF_SERVER_B);
    expect(quota.status()).toBe("ready");
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(rig.redraws()).toBe(2);
  });

  it("asks for nothing when the route comes back to a read nothing invalidated", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.status()).toBe("ready");

    // No token moved, so no refetch was in flight to drop and the coverage the
    // next frame writes is the one the answered request already wrote: the
    // answer is current, and coming back costs no request.
    quota.abandon();
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(1);
    expect(quota.status()).toBe("ready");
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_A);
    expect(rig.redraws()).toBe(1);
  });

  it("still drops a request that never answered, so the next frame asks again", async () => {
    const rig = createRig();
    const quota = rig.reads.quota;
    quota.ensure();
    expect(quota.status()).toBe("loading");

    quota.abandon();
    await rig.readHost.settle(0, QUOTA_OF_SERVER_A);
    expect(quota.data()).toBeUndefined();
    expect(quota.status()).toBe("idle");
    expect(rig.redraws()).toBe(0);

    // Nothing has answered, so the next frame that draws the read asks again.
    quota.ensure();
    expect(rig.readHost.countOf("quota")).toBe(2);
    await rig.readHost.settle(1, QUOTA_OF_SERVER_B);
    expect(quota.data()).toEqual(QUOTA_OF_SERVER_B);
    expect(quota.status()).toBe("ready");
    expect(rig.redraws()).toBe(1);
  });
});

/**
 * The home answer carries the Analytics tab's projects, which are session
 * activity (`src/psychoscript/data/tokens.ts:36`). 1.4.0's home query was
 * mounted with the route, so activity re-read it while the tab was drawn and
 * only then (`74e8fcfd:src/ui/routes.tsx:666-671`,
 * `74e8fcfd:src/native/panel-state.ts:168-172`).
 */
describe("the home answer on the tab that draws its projects", () => {
  const HOME_ANSWER = { usage: { buckets: [] }, projects: [] };

  it("follows session activity only while the Analytics tab is drawn", async () => {
    const rig = createRig();
    const home = rig.reads.home;

    // Every body opens with the status line's copy of this answer, so it is read
    // on every route; off the Analytics tab its projects are not drawn and an
    // activity event costs no request.
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(1);
    await rig.readHost.settle(0, HOME_ANSWER);
    rig.tokens.invalidate({ topic: "sessions.changed", at: 1 });
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(1);

    // Arriving at the tab adds the topic the projects follow, and the frame
    // reads the answer the tab draws — what 1.4.0's route-mounted query did.
    rig.drawAnalytics(true);
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(2);
    await rig.readHost.settle(1, HOME_ANSWER);

    // Activity while it is drawn re-reads it.
    rig.tokens.invalidate({ topic: "sessions.changed", at: 2 });
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(3);
    await rig.readHost.settle(2, HOME_ANSWER);

    // Leaving drops the topic without asking: the answer already covers the
    // three the status line draws and none of their counters moved.
    rig.drawAnalytics(false);
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(3);

    // Coming back to an answer that already covers activity asks for nothing:
    // the coverage went with the answer, not with the route.
    rig.drawAnalytics(true);
    home.ensure();
    expect(rig.readHost.countOf("home")).toBe(3);
  });
});

describe("the per-key read cache", () => {
  it("keeps every session a frame asked for, so the next frame requests none", async () => {
    const rig = createRig();
    const ids = ["ses_a", "ses_b", "ses_c"];

    // One frame: each composer pill on screen asks for its own session, and the
    // panel asks for the one its drilldown draws.
    for (const id of ids) rig.reads.session(id).ensure();
    expect(rig.readHost.countOf("session")).toBe(3);
    await rig.readHost.settleAll({ ownSummary: {} });

    // The reads that landed are kept, so the same frame again costs nothing:
    // no re-created read, no request, no settle, no redraw.
    rig.readHost.forget();
    const redrawsBefore = rig.redraws();
    for (const id of ids) rig.reads.session(id).ensure();
    expect(rig.readHost.calls).toEqual([]);
    expect(rig.redraws()).toBe(redrawsBefore);

    // A fourth id does not push the first out: the frame after it is still free.
    rig.reads.session("ses_d").ensure();
    expect(rig.readHost.calls).toEqual([{ method: "session", input: { sessionId: "ses_d" } }]);
    await rig.readHost.settleAll({ ownSummary: {} });
    rig.readHost.forget();
    for (const id of [...ids, "ses_d"]) rig.reads.session(id).ensure();
    expect(rig.readHost.calls).toEqual([]);
  });

  it("starts the cached reads over when another server answers", async () => {
    const rig = createRig();
    const before = rig.reads.session("ses_a");
    before.ensure();
    await rig.readHost.settleAll({ ownSummary: { cached: 1 } });
    expect(before.data()).toEqual({ ownSummary: { cached: 1 } });

    // The switch empties the caches: the previous server's totals are not this
    // window's, so the id is answered by a read that starts from nothing.
    rig.epoch.bump();
    const after = rig.reads.session("ses_a");
    expect(after).not.toBe(before);
    expect(after.data()).toBeUndefined();
    expect(after.status()).toBe("idle");
  });
});
