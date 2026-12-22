import { describe, expect, it, vi } from "vitest";
import {
  createWindowCacheObserver,
  type WindowCacheObserver,
} from "../src/psychoscript/data/cache-observer.js";
import type { DashboardReads } from "../src/psychoscript/data/rpc.js";

/**
 * The window's cache observer: the shared runtime, with the host's own seams.
 *
 * What is checked here is the adapter, not the runtime — the runtime's own
 * behavior comes with it from 1.4.0 (`tests/shared.cache-observer-runtime.test.ts`).
 * So each case pins one host source: the server's session list for children,
 * `Sessions.List`/`Get` for busy sessions and identity, `System.Now` for the clock, the read seam for the
 * server's history answer, and the pump's delivery for the observations
 * themselves.
 *
 * The 1.4.0 runtime takes a deferral; the window hands it `task.defer`, so this
 * test stubs `task` the way the host declares it and flushes when a case wants
 * the coalesced reconcile to run.
 */

type ReadOutcome = Awaited<ReturnType<DashboardReads["read"]>>;

interface Deferred {
  readonly pending: Array<() => void>;
  flush(): void;
}

/** `task.defer` as the VM declares it: one callback per scheduled task. */
function stubTask(): Deferred {
  const pending: Array<() => void> = [];
  vi.stubGlobal("task", {
    defer(callback: () => void) {
      pending.push(callback);
      return { cancel: () => undefined };
    },
  });
  return {
    pending,
    flush() {
      for (const callback of pending.splice(0)) callback();
    },
  };
}

function createReads(outcome: () => ReadOutcome | Promise<ReadOutcome>) {
  return { read: vi.fn(async () => outcome()) };
}

interface SessionRecord {
  readonly id: string;
  readonly serverId?: string;
  readonly directory?: string;
  readonly title?: string;
  readonly parentId?: string;
  readonly agent?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly busy?: boolean;
  readonly created?: number;
  readonly updated?: number;
}

/**
 * `Sessions`, narrowed to the members the adapter reads.
 *
 * The contract's own record is wider (`opencode.d.ts:6046-6102`); naming only
 * these keeps the double honest about what a decision may read.
 */
function createSessions(records: readonly SessionRecord[]) {
  return {
    List: vi.fn(() => records as never),
    Get: vi.fn((sessionId: string) => (records.find((it) => it.id === sessionId) ?? null) as never),
  };
}

function createObserver(options: {
  readonly records?: readonly SessionRecord[];
  readonly reads?: ReturnType<typeof createReads>;
  readonly now?: number;
  readonly get?: (path: string) => Promise<ServerResponse>;
}): WindowCacheObserver {
  return createWindowCacheObserver({
    get: options.get ?? (async () => page([])),
    reads: (options.reads ?? createReads(() => failureOutcome())) as Pick<DashboardReads, "read">,
    sessions: createSessions(options.records ?? []) as never,
    system: { Now: () => options.now ?? 5_000 } as never,
  });
}

/** One page of `GET /api/session`. */
function page(data: readonly unknown[], next?: string): ServerResponse {
  const json = { data, cursor: { next } };
  return { ok: true, status: 200, json, text: JSON.stringify(json) } as never;
}

function failureOutcome(): ReadOutcome {
  return {
    ok: false,
    error: { kind: "unreachable", status: 0, message: "this window reads nothing" },
  };
}

/** A started step, as the pump hands one on. */
function started(sessionId: string, at: number, providerID: string, id: string) {
  return {
    type: "session.step.started",
    created: at,
    data: {
      sessionID: sessionId,
      assistantMessageID: `msg_${at}`,
      model: { providerID, id },
      // The host request start: the TTL origin, never the completion.
      started: at,
    },
  } as never;
}

/** Its completion: the counters the estimate is built from. */
function ended(sessionId: string, at: number, read: number) {
  return {
    type: "session.step.ended",
    created: at,
    data: {
      sessionID: sessionId,
      assistantMessageID: `msg_${at - 100}`,
      finish: "stop",
      tokens: { input: 10, cache: { read, write: 0 } },
    },
  } as never;
}

describe("the window's cache observer", () => {
  it("ingests the pump's observations and reads the host's clock", () => {
    stubTask();
    const observer = createObserver({ now: 5_000 });
    const release = observer.runtime.subscribe("ses_ingest", () => {});
    observer.deliver(started("ses_ingest", 1_000, "anthropic", "claude-test"));
    observer.deliver(ended("ses_ingest", 1_100, 30));

    expect(observer.runtime.query("ses_ingest")).toMatchObject({
      primaryCacheReadRatio: { value: 0.75 },
      // The documented 5-minute default, dated from the host's request start.
      ttlEstimate: { kind: "documented", ttlMs: 300_000, dispatchAtMs: 1_000 },
    });
    release();
    observer.dispose();
  });

  it("reads every page of a session's children", async () => {
    stubTask();
    const child = (id: string) => ({ id, parentID: "ses_parent", title: id });
    const get = vi.fn(async (path: string) =>
      path.includes("cursor=")
        ? page([child("ses_second")])
        : page([child("ses_first")], "next page"),
    );
    const observer = createObserver({ get });
    let children: string[] = [];
    const release = observer.runtime.subscribeChildren("ses_parent", (snapshot) => {
      children = snapshot.children.map((entry) => entry.sessionId);
    });

    await vi.waitFor(() => expect(children).toEqual(["ses_first", "ses_second"]));
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "/api/session?parentID=ses_parent&limit=100",
      "/api/session?parentID=ses_parent&limit=100&cursor=next%20page",
    ]);
    release();
    observer.dispose();
  });

  it("reports a refused child list as an error, not as no children", async () => {
    stubTask();
    const get = async () => ({ ok: false, status: 500, text: "" }) as never;
    const observer = createObserver({ get });
    let status = "";
    const release = observer.runtime.subscribeChildren("ses_parent", (snapshot) => {
      status = snapshot.status;
    });

    await vi.waitFor(() => expect(status).toBe("error"));
    release();
    observer.dispose();
  });

  it("takes children from the server, busy sessions and identity from Sessions", async () => {
    const tasks = stubTask();
    const observer = createObserver({
      records: [
        {
          id: "ses_parent",
          serverId: "local",
          title: "Parent",
          agent: "build",
          providerId: "anthropic",
          modelId: "claude-test",
          created: 1_000,
          updated: 2_000,
        },
        { id: "ses_busy", serverId: "local", title: "Busy", busy: true },
      ],
      // The window itself does not know the child: it ran before the app started.
      get: async () =>
        page([
          {
            id: "ses_child",
            title: "Worker",
            parentID: "ses_parent",
            model: { providerID: "openai", id: "gpt-test", variant: "high" },
          },
        ]),
    });

    const snapshots: string[][] = [];
    const releaseChildren = observer.runtime.subscribeChildren("ses_parent", (snapshot) => {
      snapshots.push(snapshot.children.map((child) => child.sessionId));
    });
    await vi.waitFor(() => expect(snapshots.at(-1)).toEqual(["ses_child"]));

    // The child's own identity comes from the same record, so a comparison has
    // both sides without a second read.
    const releaseChild = observer.runtime.subscribe("ses_child", () => {});
    await vi.waitFor(() =>
      expect(observer.runtime.metadata("ses_child")).toMatchObject({
        title: "Worker",
        model: { providerID: "openai", id: "gpt-test", variant: "high" },
      }),
    );

    const releaseBusy = observer.runtime.subscribe("ses_busy", () => {});
    const releaseIdle = observer.runtime.subscribe("ses_parent", () => {});
    // One coalesced `session.active` snapshot: `busy` is the contract's own
    // "a turn is running", so the parent is confirmed idle and the other busy.
    tasks.flush();
    await vi.waitFor(() => expect(observer.runtime.status("ses_busy")).toBe("busy"));
    expect(observer.runtime.status("ses_parent")).toBe("idle");

    releaseChildren();
    releaseChild();
    releaseBusy();
    releaseIdle();
    observer.dispose();
  });

  it("treats an unknown history method as no history", async () => {
    stubTask();
    // An older server answers the method it does not know with a rejection;
    // the window must not turn that into an error it shows.
    const reads = createReads(() => ({
      ok: false,
      error: { kind: "rejected", status: 404, message: "unknown method" },
    }));
    const observer = createObserver({ reads });
    const release = observer.runtime.subscribe("ses_old", () => {});

    await expect(observer.runtime.bootstrapHistory(["ses_old"])).resolves.toBeUndefined();

    expect(reads.read).toHaveBeenCalledWith("cacheObserverHistory", { sessionId: "ses_old" });
    expect(observer.runtime.query("ses_old")).toBeUndefined();

    // No history is not "loaded": the next selection asks again.
    await observer.runtime.bootstrapHistory(["ses_old"]);
    expect(reads.read).toHaveBeenCalledTimes(2);

    release();
    observer.dispose();
  });

  it("applies the server's answer and stops re-reading a loaded session", async () => {
    stubTask();
    const reads = createReads(() => ({
      ok: true,
      data: {
        invocation: {
          sessionId: "ses_history",
          messageId: "msg_history",
          completedAtMs: 1_100,
          dispatchAtMs: 1_000,
          route: {
            providerId: "anthropic",
            modelId: "claude-test",
            basis: { source: "message", reference: "msg_history" },
          },
          counts: { read: 30, fresh: 10, write: 0 },
        },
      },
    }));
    const observer = createObserver({ reads });
    const release = observer.runtime.subscribe("ses_history", () => {});

    await observer.runtime.bootstrapHistory(["ses_history"]);
    expect(observer.runtime.query("ses_history")).toMatchObject({
      primaryCacheReadRatio: { value: 0.75, messageId: "msg_history" },
    });

    await observer.runtime.bootstrapHistory(["ses_history"]);
    expect(reads.read).toHaveBeenCalledOnce();

    release();
    observer.dispose();
  });

  it("treats a malformed history answer as no history", async () => {
    stubTask();
    const reads = createReads(() => ({ ok: true, data: { invocation: { sessionId: "ses_bad" } } }));
    const observer = createObserver({ reads });
    const release = observer.runtime.subscribe("ses_bad", () => {});

    await expect(observer.runtime.bootstrapHistory(["ses_bad"])).resolves.toBeUndefined();
    expect(observer.runtime.query("ses_bad")).toBeUndefined();

    release();
    observer.dispose();
  });
});
