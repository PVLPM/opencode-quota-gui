/**
 * The composer cache pill's popover.
 *
 * v1.4.0's popover held the heading and its `(i)` legend, one row per watched
 * session — the selected one under a divider, its child sessions above it,
 * oldest first — and, behind each row, the state, expiry, basis and share lines
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:891-1152`). The window draws the
 * content with the host's own nodes, so this file walks the node tree the
 * fixture recorded instead of a DOM: the strings are the assertions, and the
 * regions, labels and presses are the rest.
 *
 * The popover is not re-called by `Contribution.Refresh` — only `show` is
 * (`opencode.d.ts:402-403`) — so the memo's version is part of the contract:
 * every tick and every observation moves it, or the rows keep the numbers the
 * popover was opened with.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import type { GuiData } from "../src/psychoscript/data/index.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import type { CachePillHost, CachePillObserver } from "../src/psychoscript/ui/cache-pill.js";
import { createSurface } from "../src/psychoscript/ui/surface.js";
import type { CacheObserverClassification } from "../src/shared/cache-observer.js";
import type {
  CacheObserverChildrenSnapshot,
  CacheObserverModelMismatch,
  CacheObserverSessionMeta,
  CacheObserverTransport,
} from "../src/shared/cache-observer-runtime.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* The host's library, through Node's loader -------------------------------- */

const HOST_LIBRARY = "@opencode/ui";

/**
 * The host's `@opencode/ui` plus `image`, which a provider's mark draws.
 *
 * The fixture records the nodes a render asks for; `image` is added here rather
 * than in the shared fixture because the marks are the only images the pill
 * draws, and a row test needs to see the file a mark names.
 */
const library = {
  ...hostUi,
  image: (...args: unknown[]) => ({ kind: "image", args }),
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
let createCachePill: typeof import("../src/psychoscript/ui/cache-pill.js").createCachePill;

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ createCachePill } = await import("../src/psychoscript/ui/cache-pill.js"));
});

afterAll(() => {
  restoreHostLibrary();
});

/* The fixture --------------------------------------------------------------- */

const NOW = Date.parse("2026-01-01T00:10:00Z");
const PROPS: ComposerPillProps = { sessionId: "ses_main", directory: "/workspace" };

/** Lets a settled promise's continuation and the frame it asks for run. */
async function flush(turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

/** One node the fake `@opencode/ui` recorded: its kind and its arguments. */
interface Rendered {
  readonly kind: string;
  readonly args: readonly unknown[];
}

/** Every node in a render, depth first, in draw order. */
function nodesOf(node: unknown): Rendered[] {
  const found: Rendered[] = [];
  const walk = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const child of value) walk(child);
      return;
    }
    if (typeof value !== "object") return;
    const rendered = value as Rendered;
    if (typeof rendered.kind !== "string" || !Array.isArray(rendered.args)) return;
    found.push(rendered);
    for (const arg of rendered.args) walk(arg);
  };
  walk(node);
  return found;
}

/** Every text string a render drew, in draw order. */
function textsOf(node: unknown): string[] {
  return nodesOf(node)
    .filter((rendered) => rendered.kind === "text")
    .map((rendered) => String(rendered.args[0]));
}

/** The content of the `text` node whose style or props carry `key`. */
function textOfKey(node: unknown, key: string): string | undefined {
  for (const rendered of nodesOf(node)) {
    if (rendered.kind !== "text") continue;
    const named = rendered.args.some(
      (arg) =>
        arg !== null && typeof arg === "object" && (arg as Record<string, unknown>).key === key,
    );
    if (named) return String(rendered.args[0]);
  }
  return undefined;
}

/** The first node whose props carry `key`, so its subtree can be walked. */
function nodeByKey(node: unknown, key: string): Rendered | undefined {
  return nodesOf(node).find((rendered) =>
    rendered.args.some(
      (arg) =>
        arg !== null && typeof arg === "object" && (arg as Record<string, unknown>).key === key,
    ),
  );
}

/** The style a render gave the `text` node drawing `content`. */
function styleOfText(node: unknown, content: string): Record<string, unknown> | undefined {
  for (const rendered of nodesOf(node)) {
    if (rendered.kind !== "text" || String(rendered.args[0]) !== content) continue;
    return rendered.args[1] as Record<string, unknown> | undefined;
  }
  return undefined;
}

/** The props of the first node whose props carry `field` (and `value`, if given). */
function nodeWith(
  node: unknown,
  field: string,
  value?: unknown,
): Record<string, unknown> | undefined {
  for (const rendered of nodesOf(node)) {
    for (const arg of rendered.args) {
      if (arg === null || typeof arg !== "object" || Array.isArray(arg)) continue;
      const props = arg as Record<string, unknown>;
      if (!(field in props)) continue;
      if (value !== undefined && props[field] !== value) continue;
      return props;
    }
  }
  return undefined;
}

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

function observation(
  fields: Partial<CacheObserverClassification> = {},
): CacheObserverClassification {
  return {
    color: "green",
    reason: "estimated-reuse-within-ttl",
    primaryCacheReadTelemetry: "available",
    primaryCacheReadRatio: { value: 0.8, observedAtMs: NOW - 60_000 },
    ttlEstimate: {
      kind: "configured",
      ttlMs: 300_000,
      source: "Current host settings snapshot",
      reference: "test",
      assumption: "configured window",
      dispatchAtMs: NOW - 60_000,
      deadlineAtMs: NOW + 240_000,
    },
    ...fields,
  };
}

interface Fixture {
  observed: CacheObserverClassification | undefined;
  /** Per-session readings, for a child that answers differently from its parent. */
  observations: Record<string, CacheObserverClassification | undefined>;
  status: "busy" | "idle" | "unknown";
  /** Per-session statuses, for a child that is busy while its parent is idle. */
  statusById: Record<string, "busy" | "idle" | "unknown">;
  mismatch: CacheObserverModelMismatch;
  transport: CacheObserverTransport;
  metadata: Record<string, CacheObserverSessionMeta>;
  children: CacheObserverChildrenSnapshot | undefined;
  /** What the one history read does: stay in flight, fail, or never start. */
  history: "pending" | "failing";
}

function baseFixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    observed: observation(),
    observations: {},
    status: "idle",
    statusById: {},
    mismatch: { status: "unknown" },
    transport: { rpc: "live", hostEvents: "observed" },
    history: "pending",
    metadata: {
      ses_main: {
        title: "Main session",
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
      },
    },
    children: { status: "ready", children: [] },
    ...overrides,
  };
}

function createPill(fixture: Fixture = baseFixture(), routed = "ses_main") {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  const listeners = new Set<() => void>();
  const childrenListeners = new Set<(snapshot: CacheObserverChildrenSnapshot) => void>();
  const opened: string[] = [];
  const fires: number[] = [];
  const observer: CachePillObserver = {
    query: (sessionId: string) => fixture.observations[sessionId] ?? fixture.observed,
    subscribe: (_sessionId: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    status: (sessionId: string) => fixture.statusById[sessionId] ?? fixture.status,
    metadata: (sessionId: string) => fixture.metadata[sessionId],
    modelMismatch: () => fixture.mismatch,
    transport: () => fixture.transport,
    // The seams the history coordinator listens to: inert, because the popover
    // cases move the share directly.
    subscribeTransport: () => () => {},
    subscribeGaps: () => () => {},
    subscribeHistoryEligibility: () => () => {},
    subscribeModelMismatchTransitions: () => () => {},
    subscribeChildren: (
      _sessionId: string,
      listener: (snapshot: CacheObserverChildrenSnapshot) => void,
    ) => {
      childrenListeners.add(listener);
      if (fixture.children !== undefined) listener(fixture.children);
      return () => {
        childrenListeners.delete(listener);
      };
    },
    bootstrapHistory: () =>
      fixture.history === "failing"
        ? Promise.reject(new Error("The history read failed."))
        : new Promise<void>(() => {}),
  };
  const host: CachePillHost = {
    routed: () => routed,
    zoneOffset: () => () => 0,
    fire: () => {
      fires.push(fires.length + 1);
    },
    openSession: (sessionId) => {
      opened.push(sessionId);
    },
  };
  const view = createFakeView();
  const pill = createCachePill(host, observer);
  return {
    pill,
    view,
    fixture,
    opened,
    fires,
    /** One popover render, as the host makes it. */
    render() {
      return pill.renderMenu(view as unknown as View, PROPS);
    },
    notify() {
      for (const listener of [...listeners]) listener();
    },
    notifyChildren(snapshot: CacheObserverChildrenSnapshot) {
      fixture.children = snapshot;
      for (const listener of [...childrenListeners]) listener(snapshot);
    },
  };
}

/* The popover --------------------------------------------------------------- */

describe("the cache pill's zone", () => {
  /**
   * One pill wired the way `contributions.ts` wires it: the zone comes from the
   * surface's own window offset, not from `zoneOf(undefined)`.
   */
  function createWiredPill(observed: CacheObserverClassification | undefined) {
    const warnings: string[] = [];
    const surface = createSurface({
      data: {
        tokens: createDataTokens(),
        epoch: createServerEpoch(),
        reads: { read: () => Promise.resolve({ ok: true as const, data: undefined }) },
      } as unknown as GuiData,
      layout: { OpenPanel: () => {}, OpenSettings: () => {} },
      tabs: { Open: () => {} },
      windowOffset: () => 3_600,
      warn: (message: string) => {
        warnings.push(message);
      },
      signal: { Fire: () => {} },
    } as unknown as Parameters<typeof createSurface>[0]);
    const listeners = new Set<() => void>();
    const observer: CachePillObserver = {
      query: (sessionId: string) => (sessionId === "ses_main" ? observed : undefined),
      subscribe: (_sessionId: string, listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      status: () => "idle",
      metadata: () => ({ title: "Main session" }),
      modelMismatch: () => ({ status: "unknown" }),
      transport: () => ({ rpc: "live", hostEvents: "observed" }),
      subscribeTransport: () => () => {},
      subscribeGaps: () => () => {},
      subscribeHistoryEligibility: () => () => {},
      subscribeModelMismatchTransitions: () => () => {},
      subscribeChildren: () => () => {},
      bootstrapHistory: () => new Promise<void>(() => {}),
    };
    const pill = createCachePill(
      {
        routed: () => "ses_main",
        zoneOffset: () => surface.windowOffset,
        reducedMotion: () => false,
        fire: () => {},
        openSession: () => {},
      },
      observer,
    );
    return { pill, surface, warnings, view: createFakeView() };
  }

  it("writes the window's wall time without asking for a payload offset table", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    // The pill dates the observer's own events, which carry no offset table:
    // it must not be told that "that server predates the field".
    const { pill, surface, warnings, view } = createWiredPill(observation());
    const texts = textsOf(pill.renderMenu(view as unknown as View, PROPS));

    expect(warnings).toEqual([]);
    expect(texts).toContain("Estimated expiry 01:14");
    expect(texts).toContain("Cache 80.00% · Partial reuse · last completed call 01:09");

    // The payload path is unchanged: a dated payload without its table is
    // reported, once, and drawn in the window's zone.
    expect(surface.zoneOf(undefined)(0)).toBe(3_600);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("A dated payload carried no zone offsets");
  });
});

describe("the cache pill's popover", () => {
  it("draws v1.4.0's heading, and the legend only when its (i) is pressed", () => {
    const { render, fires } = createPill();
    const closed = render();

    expect(textsOf(closed)).toContain("Cache observation");
    expect(textsOf(closed).some((text) => text.startsWith("TTL ~:"))).toBe(false);
    expect(nodeWith(closed, "label", "Cache status legend")).toBeUndefined();

    const toggle = nodeWith(closed, "key", "cache-pill-legend-toggle");
    expect(toggle?.label).toBe("About cache observations");
    expect(toggle?.icon).toBe("info");
    expect(toggle?.pressed).toBe(false);

    // A press is a frame: the button's handler opens the legend and the window
    // redraws, which is what re-calls this render.
    (toggle?.onPress as () => void)();
    expect(fires.length).toBe(1);

    const open = render();
    const legend = nodeWith(open, "label", "Cache status legend");
    expect(legend?.role).toBe("group");
    const lines = textsOf(open).filter((text) => text.startsWith("TTL ~:") || text.includes(":"));
    // v1.4.0's six caveats, verbatim.
    expect(textsOf(open)).toContain(
      "TTL ~: estimated countdown from current settings, documentation, or observed reuse; not an authoritative expiry.",
    );
    expect(textsOf(open)).toContain(
      "Reuse share: Low reuse up to 50%, Partial reuse above 50% to under 90%, Hit 90% or more, Miss only for a confirmed zero. Unknown: missing, invalid, or a reported zero, which the host cannot tell from missing data.",
    );
    expect(textsOf(open)).toContain(
      "Colors: green within lifetime, yellow uncertain or near expiry, red expired or invalidated, grey unknown. Estimates, not guarantees.",
    );
    expect(lines.length).toBeGreaterThanOrEqual(6);

    // The same press closes it again.
    (nodeWith(open, "key", "cache-pill-legend-toggle")?.onPress as () => void)();
    expect(textsOf(render()).some((text) => text.startsWith("TTL ~:"))).toBe(false);
  });

  it("lists the selected session under the divider with its identity, figures and detail", () => {
    const { render } = createPill();
    const texts = textsOf(render());

    expect(texts).toContain("Main session");
    expect(texts).toContain("build");
    // A known provider's mark replaces the text prefix, so the row draws
    // `model#effort` (`74e8fcfd:src/ui/components/model-identity-mark.tsx:39-47`).
    expect(texts).toContain("gpt-5");
    expect(texts).toContain("~4:00");
    expect(texts).toContain(" · 80.00% · Partial reuse");
    // The hover bubble's four lines, under the row.
    expect(texts).toContain("Estimated within retention");
    expect(texts).toContain("Estimated expiry 00:14");
    expect(texts).toContain("Basis · Current host settings snapshot (configured)");
    expect(texts).toContain("Cache 80.00% · Partial reuse · last completed call 00:09");
    expect(nodesOf(render()).some((rendered) => rendered.kind === "divider")).toBe(true);
  });

  it("draws the agent as v1.4.0's bordered 10 px chip", () => {
    const { render } = createPill();
    const chip = nodeByKey(render(), "agent-ses_main");

    // `.qg-cache-agent` (`74e8fcfd:src/native/native.css`): a 1 px weak border,
    // a 4 px radius and 1/6 padding around 10 px text.
    expect(chip?.args[0]).toMatchObject({ border: "border-weak", radius: 4, px: 6, py: 1 });
    expect(styleOfText(render(), "build")).toMatchObject({ size: 10, color: "text-base" });
  });

  it("carries v1.4.0's spoken state on the row's accessible name, and opens the session", () => {
    const { render, opened } = createPill();
    const body = nodeWith(render(), "key", "body-ses_main");

    expect(body?.role).toBe("button");
    expect(body?.label).toBe(
      "Agent: build. Model: openai/gpt-5. Estimated within retention. TTL about 4m 0s, estimated. Cache 80.00%, partial reuse.",
    );

    (body?.onPress as () => void)();
    expect(opened).toEqual(["ses_main"]);
  });

  it("draws the unknown state, with the dot named the way v1.4.0 named it", () => {
    const { render } = createPill(
      baseFixture({
        observed: undefined,
        metadata: {},
        children: { status: "ready", children: [] },
      }),
    );
    const rendered = render();
    const texts = textsOf(rendered);

    // An empty session is unknown, and 1.4.0's fallback title names it.
    expect(texts).toContain("Loading session…");
    expect(texts).toContain("unknown");
    expect(texts).toContain(" · unknown");
    const body = nodeWith(rendered, "key", "body-ses_main");
    expect(body?.label).toBe("Cache observation unknown. TTL unavailable. Cache unknown.");
    expect(nodeWith(rendered, "label", "Cache observation unknown")).toBeDefined();
  });

  it("puts the child sessions above the selected one, oldest first, newest last", () => {
    const { render, fixture } = createPill(
      baseFixture({
        metadata: {
          ses_main: { title: "Main session" },
          ses_old: { title: "Older worker", createdAtMs: 10, updatedAtMs: 10 },
          ses_new: {
            title: "Newer worker",
            model: { providerID: "anthropic", id: "sonnet", variant: "high" },
          },
        },
        children: {
          status: "ready",
          children: [
            { sessionId: "ses_new", label: "Newer worker" },
            { sessionId: "ses_old", label: "Older worker" },
            { sessionId: "ses_bare", label: "" },
          ],
        },
      }),
    );
    fixture.metadata.ses_new = {
      title: "Newer worker",
      updatedAtMs: 30,
      ...fixture.metadata.ses_new,
    };
    fixture.metadata.ses_bare = { updatedAtMs: 20 };
    const texts = textsOf(render());
    // Oldest first, the untitled child by its own fallback, the main row last.
    expect(texts.indexOf("Older worker")).toBeGreaterThanOrEqual(0);
    expect(texts.indexOf("Older worker")).toBeLessThan(texts.indexOf("Untitled child session"));
    expect(texts.indexOf("Untitled child session")).toBeLessThan(texts.indexOf("Newer worker"));
    expect(texts.indexOf("Newer worker")).toBeLessThan(texts.lastIndexOf("Main session"));
    // A child's model line is its bare identity beside the provider's mark.
    expect(texts).toContain("sonnet#high");
  });

  it("marks a busy child as running in its spoken state", () => {
    const { render, fixture } = createPill(
      baseFixture({
        status: "busy",
        metadata: { ses_main: { title: "Main session" }, ses_child: { title: "Worker" } },
        children: { status: "ready", children: [{ sessionId: "ses_child", label: "Worker" }] },
      }),
    );
    const body = nodeWith(render(), "key", "body-ses_child");

    expect(fixture.status).toBe("busy");
    expect(String(body?.label)).toContain("Running.");
  });

  it("says what is loading and what failed, for the child list and the history read", () => {
    const loading = createPill(
      baseFixture({ children: { status: "loading", children: [] }, observed: undefined }),
    );
    expect(textsOf(loading.render())).toContain("Loading child sessions…");
    expect(textsOf(loading.render())).toContain("Loading cache history…");

    const failed = createPill(
      baseFixture({ children: { status: "error", children: [] }, observed: undefined }),
    );
    expect(textsOf(failed.render())).toContain("Could not load child sessions.");
  });

  it("drops the failed history line once the share it asked for arrives", async () => {
    const { render, fixture } = createPill(
      baseFixture({ observed: undefined, history: "failing" }),
    );

    // The read is in flight on the first frame, and its failure settles after
    // the continuation runs (`74e8fcfd:src/native/cache-composer-pill.tsx:700-719`).
    expect(textsOf(render())).toContain("Loading cache history…");
    await flush();
    expect(textsOf(render())).toContain("Could not load cache history.");

    // A live share is the answer that read was for: v1.4.0's coordinator wrote
    // `ready` when its demand list emptied (`…:600-605`).
    fixture.observed = observation();
    expect(textsOf(render())).not.toContain("Could not load cache history.");
    expect(textsOf(render())).not.toContain("Loading cache history…");
  });

  it("draws the mismatched model's danger dot and its sentence, off the runtime", () => {
    const { render } = createPill(
      baseFixture({
        mismatch: {
          status: "mismatched",
          selectedModel: { providerID: "openai", id: "gpt-5" },
          cacheRoute: { providerID: "anthropic", id: "sonnet" },
        },
      }),
    );
    const rendered = render();
    const texts = textsOf(rendered);

    expect(texts).toContain("Selected model differs from the last observed route.");
    expect(nodeWith(rendered, "key", "dot-ses_main")?.fill).toBe("status-danger");
    expect(String(nodeWith(rendered, "key", "body-ses_main")?.label)).toContain(
      "Selected model differs from the last observed route.",
    );
  });

  it("tones the dot from the observation's colour", () => {
    const warn = createPill(
      baseFixture({
        observed: observation({ color: "yellow", reason: "estimated-ttl-near-expiry" }),
      }),
    );
    expect(nodeWith(warn.render(), "key", "dot-ses_main")?.fill).toBe("status-warning");

    const grey = createPill(baseFixture({ observed: undefined }));
    expect(nodeWith(grey.render(), "key", "dot-ses_main")?.fill).toBe("text-weaker");
  });

  it("draws the newest tick, observation and child update on the next render", () => {
    const { pill, render, notify, notifyChildren } = createPill();
    // The capsule is what arms the countdown; the popover only draws it.
    pill.show(PROPS);
    render();

    // The countdown's own tick: the figures under the row are one second newer.
    vi.advanceTimersByTime(1_000);
    expect(textsOf(render())).toContain("~3:59");

    // An observation and a child list are the frame's other two inputs.
    notify();
    render();
    notifyChildren({ status: "ready", children: [{ sessionId: "ses_child", label: "Worker" }] });
    expect(textsOf(render())).toContain("Worker");
  });

  it("ticks for a child's deadline while the session above it has none", () => {
    const { pill, render, fixture } = createPill(
      baseFixture({
        // The selected session answers nothing about its lifetime; the child it
        // lists carries the only deadline on screen (`…:627-640`).
        observed: observation({ ttlEstimate: undefined }),
        observations: { ses_child: observation() },
        metadata: { ses_main: { title: "Main session" }, ses_child: { title: "Worker" } },
        children: { status: "ready", children: [{ sessionId: "ses_child", label: "Worker" }] },
      }),
    );
    fixture.observed = observation({ ttlEstimate: undefined });

    expect(textOfKey(render(), "ttl-ses_child")).toBe("~4:00");
    expect(textOfKey(render(), "ttl-ses_main")).toBe("unknown");
    // The capsule is what arms the countdown, and it arms it for the child.
    pill.show(PROPS);

    vi.advanceTimersByTime(1_000);
    expect(textOfKey(render(), "ttl-ses_child")).toBe("~3:59");
  });

  it("fills the host's popover frame instead of asking for its own width", () => {
    const tree = createPill().render();

    // The host owns the frame (its width, a 4 pt inset): about 322 px live, so
    // a fixed 380 drew the figures and the (i) outside it. v1.4.0's
    // `.qg-cache-menu` was `width: 100%`.
    const menu = nodeByKey(tree, "cache-pill-menu");
    expect(menu?.args[0]).toMatchObject({ w: "full" });
    expect((menu?.args[0] as Record<string, unknown>).maxW).toBeUndefined();

    // The heading gives way before the (i): the title truncates, the button
    // keeps its place at the row's end.
    expect(styleOfText(tree, "Cache observation")).toMatchObject({
      grow: 1,
      minW: 0,
      truncate: true,
    });
  });

  it("scrolls the child rows alone, and lets no long figure cover a row's identity", () => {
    const tree = createPill(
      baseFixture({
        children: {
          status: "ready",
          children: Array.from({ length: 30 }, (_, index) => ({
            sessionId: `ses_child_${index}`,
            label: `Worker ${index}`,
          })),
        },
      }),
    ).render();

    // v1.4.0's `.qg-cache-children`: 15rem, then a scroll bar.
    const children = nodeByKey(tree, "cache-pill-children");
    expect(children?.args[0]).toMatchObject({ maxH: 240, scrollY: true });
    expect(nodeByKey(children, "row-ses_child_29")).toBeDefined();
    // The selected session stays outside the scrolling part.
    expect(nodeByKey(children, "row-ses_main")).toBeUndefined();
    expect(nodeByKey(tree, "row-ses_main")).toBeDefined();

    // The figures are bounded, and both lines end in an ellipsis.
    expect(nodeByKey(tree, "metrics-ses_main")?.args[0]).toMatchObject({ maxW: 160 });
    expect(nodeByKey(tree, "ttl-ses_main")?.args[1]).toMatchObject({ truncate: true });
    expect(nodeByKey(tree, "model-text-ses_main")?.args[1]).toMatchObject({ truncate: true });
  });

  it("draws a known provider as its mark and model#effort, and an unknown one in full", () => {
    const { render } = createPill(
      baseFixture({
        metadata: {
          ses_main: {
            title: "Main session",
            model: { providerID: "openai", id: "gpt-5", variant: "high" },
          },
          ses_bare: { title: "Bare provider", model: { providerID: "nonesuch", id: "m1" } },
        },
        children: {
          status: "ready",
          children: [{ sessionId: "ses_bare", label: "Bare provider" }],
        },
      }),
    );
    const rendered = render();

    // The catalog knows openai: the row draws its mark beside `model#effort`,
    // and names both with the whole identity (`…:1027-1031`).
    expect(textOfKey(rendered, "model-text-ses_main")).toBe("gpt-5#high");
    const marked = nodeWith(rendered, "key", "model-ses_main");
    expect(marked?.role).toBe("img");
    expect(marked?.label).toBe("OpenAI: openai/gpt-5#high");
    expect(marked?.help).toBe("openai/gpt-5#high");
    expect(
      nodesOf(rendered).some(
        (entry) =>
          entry.kind === "image" &&
          (entry.args[0] as { src?: unknown } | undefined)?.src === "marks/openai.svg",
      ),
    ).toBe(true);

    // An unknown provider keeps the full text, so no generic mark loses the
    // identity it stands for.
    expect(textOfKey(rendered, "model-text-ses_bare")).toBe("nonesuch/m1");
    expect(nodeWith(rendered, "key", "model-ses_bare")?.label).toBeUndefined();
    expect(nodeWith(rendered, "key", "model-ses_bare")?.help).toBe("nonesuch/m1");
  });

  it("draws the busy ring on a running child row, and never on the selected one", () => {
    const { render } = createPill(
      baseFixture({
        statusById: { ses_child: "busy" },
        metadata: {
          ses_main: { title: "Main session" },
          ses_child: { title: "Worker" },
          ses_idle: { title: "Idle worker" },
        },
        children: {
          status: "ready",
          children: [
            { sessionId: "ses_child", label: "Worker" },
            { sessionId: "ses_idle", label: "Idle worker" },
          ],
        },
      }),
    );
    const rendered = render();

    // v1.4.0 reserved the slot on every child row and drew the ring only while
    // the host reported the session busy (`…:921-932`).
    expect(nodesOf(rendered).filter((entry) => entry.kind === "loader")).toHaveLength(1);
    const ring = nodeWith(rendered, "key", "busy-ses_child");
    expect(ring?.role).toBe("img");
    expect(ring?.label).toBe("Running");
    // The idle child keeps the slot: a state change never shifts the row.
    const slot = nodeWith(rendered, "key", "busy-ses_idle");
    expect(slot).toMatchObject({ w: 10, h: 10 });
    expect(slot?.label).toBeUndefined();
    // The selected session has no slot at all.
    expect(nodeWith(rendered, "key", "busy-ses_main")).toBeUndefined();
  });

  it("keeps the state lines in the dot's tooltip, not in the row", () => {
    const { render } = createPill();
    const rendered = render();

    // v1.4.0's bubble: two primary lines and two notes (`…:1122-1131`), inside
    // the tooltip the dot opens rather than under the row.
    const dotTip = nodeByKey(rendered, "dot-tip-ses_main");
    expect(dotTip).toBeDefined();
    const tipTexts = textsOf(dotTip);
    expect(tipTexts).toContain("Estimated within retention");
    expect(tipTexts).toContain("Estimated expiry 00:14");
    expect(tipTexts).toContain("Basis · Current host settings snapshot (configured)");
    expect(tipTexts).toContain("Cache 80.00% · Partial reuse · last completed call 00:09");
    expect(styleOfText(dotTip, "Estimated within retention")?.size).toBe(12);
    expect(styleOfText(dotTip, "Estimated expiry 00:14")?.size).toBe(12);
    expect(styleOfText(dotTip, "Basis · Current host settings snapshot (configured)")?.size).toBe(
      11,
    );
    expect(
      styleOfText(dotTip, "Cache 80.00% · Partial reuse · last completed call 00:09")?.size,
    ).toBe(11);

    // The row itself draws no detail line: the dot's bubble is where they live.
    const body = nodeByKey(rendered, "body-ses_main");
    expect(textsOf(body)).not.toContain("Estimated within retention");
    expect(textsOf(body)).not.toContain("Basis · Current host settings snapshot (configured)");
  });

  it("keeps the figures' full labels in their own tooltip", () => {
    const { render } = createPill();
    const rendered = render();

    // The metrics bubble is 1.4.0's `metricsText`: both labels, not the
    // popover's short values (`…:881-886`).
    const metricsTip = nodeByKey(rendered, "metrics-tip-ses_main");
    expect(metricsTip).toBeDefined();
    expect(textsOf(metricsTip)).toContain("TTL ~4:00 · Cache 80.00% · Partial reuse");
    expect(textsOf(nodeByKey(rendered, "metrics-ses_main"))).toEqual([
      "~4:00",
      " · 80.00% · Partial reuse",
    ]);
  });

  it("draws the pill's own session once, even when the child list names it", () => {
    const { render } = createPill(
      baseFixture({
        metadata: { ses_main: { title: "Main session" }, ses_child: { title: "Worker" } },
        children: {
          status: "ready",
          children: [
            { sessionId: "ses_main", label: "Main session" },
            { sessionId: "ses_child", label: "Worker" },
          ],
        },
      }),
    );
    const texts = textsOf(render());

    // v1.4.0 filtered the selected session out of the child rows and drew it
    // under the divider (`…:1100-1120`).
    expect(texts.filter((text) => text === "Main session")).toHaveLength(1);
    expect(texts).toContain("Worker");
  });
});
