import { describe, expect, it } from "vitest";
import {
  buildSyntheticUsageActivity,
  buildSyntheticUsageSnapshot,
} from "../scripts/fixtures/synthetic-usage.mjs";
import {
  createHttpDashboardClient,
  DashboardError,
  parseUsageActivitySnapshot,
  parseUsageSnapshot,
} from "../src/ui/dashboard-client.js";

/** The browser Usage read is a plain same-origin GET with its own range key. */
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

describe("usage HTTP client", () => {
  it("requests the usage route with the requested Usage range", async () => {
    const requests: string[] = [];
    const payload = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const client = createHttpDashboardClient({
      fetchImpl: async (input) => {
        requests.push(String(input));
        return Response.json(payload);
      },
    });

    await expect(client.usage({ range: "7d" })).resolves.toEqual(payload);
    expect(requests).toEqual(["/api/v1/usage?range=7d"]);
  });

  it("rejects a malformed usage payload instead of trusting it", () => {
    const payload = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const account = payload.accounts[0];
    const window = account.windows[0];

    expect(() => parseUsageSnapshot(payload)).not.toThrow();
    expect(() =>
      parseUsageSnapshot({
        ...payload,
        accounts: [{ ...account, windows: [{ ...window, links: [] }] }],
      }),
    ).toThrow(DashboardError);
    expect(() =>
      parseUsageSnapshot({
        ...payload,
        accounts: [
          {
            ...account,
            windows: [
              {
                ...window,
                intervals: [{ ...window.intervals[0], activity: [{ model: 99 }] }],
              },
            ],
          },
        ],
      }),
    ).toThrow(DashboardError);
    expect(() =>
      parseUsageSnapshot({
        ...payload,
        importedActivity: [{ ...payload.importedActivity[0], incomplete: "nope" }],
      }),
    ).toThrow(DashboardError);
  });

  it("ignores a zone-offset table the browser dashboard never reads", () => {
    // The v1.4.0 dashboard formatted with the payload's zone name through the
    // browser's `Intl`, so a server that adds the table changes nothing it
    // draws: `parseUsageSnapshot` reads the fields it knows and drops the rest.
    const payload = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const withTable = {
      ...payload,
      utcOffsets: [
        { fromMs: NOW - 86_400_000, offsetSeconds: 0 },
        { fromMs: NOW + 86_400_000, offsetSeconds: 3600 },
      ],
    };

    expect(parseUsageSnapshot(withTable)).toEqual(parseUsageSnapshot(payload));
  });

  it("requests the recorded-activity enrichment from its own route", async () => {
    const requests: string[] = [];
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const client = createHttpDashboardClient({
      fetchImpl: async (input) => {
        requests.push(String(input));
        return Response.json(payload);
      },
    });

    await expect(client.usageActivity({ range: "7d" })).resolves.toEqual(payload);
    expect(requests).toEqual(["/api/v1/usage/activity?range=7d"]);
  });

  it("rejects a malformed enrichment payload instead of trusting it", () => {
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const recorded = payload.accounts[0]!;

    expect(() => parseUsageActivitySnapshot(payload)).not.toThrow();
    // An unknown state is not activity.
    expect(() =>
      parseUsageActivitySnapshot({
        ...payload,
        accounts: [{ ...recorded, state: "probably" }],
      }),
    ).toThrow(DashboardError);
    // An unknown scope can never be read as account-scoped.
    expect(() =>
      parseUsageActivitySnapshot({
        ...payload,
        accounts: [{ ...recorded, scope: "global" }],
      }),
    ).toThrow(DashboardError);
    // A recorded entry without totals is missing, not zero.
    expect(() =>
      parseUsageActivitySnapshot({
        ...payload,
        accounts: [{ accountKey: recorded.accountKey, providerId: "openai", state: "recorded" }],
      }),
    ).toThrow(DashboardError);
    // Interval totals must stay aligned to a real interval ordinal.
    expect(() =>
      parseUsageActivitySnapshot({
        ...payload,
        accounts: [
          {
            ...recorded,
            windows: [
              {
                ...recorded.windows[0],
                intervals: [{ ...recorded.windows[0].intervals[0], index: -1 }],
              },
            ],
          },
        ],
      }),
    ).toThrow(DashboardError);
  });

  it("reads an optional sync marker as a boolean, never as text", () => {
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const recorded = payload.accounts[0]!;

    const parsed = parseUsageActivitySnapshot({
      ...payload,
      accounts: [{ ...recorded, syncing: true }, ...payload.accounts.slice(1)],
    }).accounts[0];
    expect(parsed?.state).toBe("recorded");
    if (parsed?.state !== "recorded") throw new Error("expected a recorded card");
    expect(parsed.syncing).toBe(true);

    expect(() =>
      parseUsageActivitySnapshot({
        ...payload,
        accounts: [{ ...recorded, syncing: "yes" }, ...payload.accounts.slice(1)],
      }),
    ).toThrow(DashboardError);
  });

  it("reads an optional pool ordinal as an integer, never as a label", () => {
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const recorded = payload.accounts[0];
    if (recorded === undefined) throw new Error("the fixture has no account");
    const window = recorded.windows[0];
    if (window === undefined) throw new Error("the fixture has no window");
    const withPool = (pool: unknown) => ({
      ...payload,
      accounts: [
        { ...recorded, windows: [{ ...window, pool }, ...recorded.windows.slice(1)] },
        ...payload.accounts.slice(1),
      ],
    });

    const parsed = parseUsageActivitySnapshot(withPool(2)).accounts[0];
    expect(parsed?.state).toBe("recorded");
    if (parsed?.state !== "recorded") throw new Error("expected a recorded card");
    expect(parsed.windows[0]?.pool).toBe(2);
    // Absent stays absent: an old payload is not given a guessed pool.
    const old = parseUsageActivitySnapshot(withPool(undefined)).accounts[0];
    if (old?.state !== "recorded") throw new Error("expected a recorded card");
    expect(old.windows[0]?.pool).toBeUndefined();
    for (const bad of [-1, 1.5, "1"]) {
      expect(() => parseUsageActivitySnapshot(withPool(bad))).toThrow(DashboardError);
    }
  });

  it("parses the identity part a boundary reports, and rejects an unknown one", () => {
    const payload = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const account = payload.accounts[0];
    const window = account.windows[0];
    const links = window.points
      .slice(1)
      .map((_point, index) =>
        index === 0
          ? { kind: "boundary", boundary: "identity-change", change: "plan" }
          : { kind: "observed" },
      );

    const parsed = parseUsageSnapshot({
      ...payload,
      accounts: [{ ...account, windows: [{ ...window, links }] }],
    });
    expect(parsed.accounts[0]?.windows[0]?.links[0]).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "plan",
    });

    expect(() =>
      parseUsageSnapshot({
        ...payload,
        accounts: [
          {
            ...account,
            windows: [
              {
                ...window,
                links: links.map((link, index) =>
                  index === 0 ? { ...link, change: "colour" } : link,
                ),
              },
            ],
          },
        ],
      }),
    ).toThrow(DashboardError);
  });

  it("accepts a chart payload that does not carry imported activity", () => {
    const payload = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const { importedActivity: _dropped, ...chartOnly } = payload as Record<string, unknown>;
    const parsed = parseUsageSnapshot(chartOnly);
    // Absent is a different shape from an empty list: the chart read does not
    // serve imported activity at all (D13).
    expect(parsed.importedActivity).toBeUndefined();
  });
});
