import { describe, expect, it } from "vitest";
import { encodeAnalyticsEntityToken } from "../src/contracts/analytics-entity.js";
import { bridgeCallFor, hasEmbedBridge } from "../src/ui/embed-bridge.js";

/**
 * The page's half of the bridge: what one dashboard request means.
 *
 * `src/ui/embed-bridge.ts` replaces the client's two transport seams and nothing
 * else, so the only thing it decides is which plugin RPC method a URL and verb
 * stand for. That mapping is the whole surface the page can reach — everything
 * else it knows how to do is the shipped client — which is why it is pinned here
 * path by path, including the group read whose URL spells a query the RPC takes
 * as one object.
 *
 * The live half (the request map, the stream) needs a `window` and is exercised
 * by the relay's own tests from the other side.
 */

describe("the embedded dashboard's request mapping", () => {
  it("maps every read the client makes to the method of the same name", () => {
    expect(bridgeCallFor("/api/v1/health")).toEqual({ method: "health", input: {} });
    expect(bridgeCallFor("/api/v1/diagnostics")).toEqual({ method: "diagnostics", input: {} });
    expect(bridgeCallFor("/api/v1/quota")).toEqual({ method: "quota", input: {} });
    expect(bridgeCallFor("/api/v1/usage?range=7d")).toEqual({
      method: "usage",
      input: { range: "7d" },
    });
    expect(bridgeCallFor("/api/v1/usage/activity?range=30d")).toEqual({
      method: "usageActivity",
      input: { range: "30d" },
    });
    expect(bridgeCallFor("/api/v1/home?range=24h")).toEqual({
      method: "home",
      input: { range: "24h" },
    });
    expect(bridgeCallFor("/api/v1/home?range=24h&background=true")).toEqual({
      method: "home",
      input: { range: "24h", background: true },
    });
    expect(bridgeCallFor("/api/v1/projects/proj_1?range=7d")).toEqual({
      method: "project",
      input: { projectId: "proj_1", range: "7d" },
    });
    expect(bridgeCallFor("/api/v1/sessions/ses_1")).toEqual({
      method: "session",
      input: { sessionId: "ses_1" },
    });
    expect(bridgeCallFor("/api/v1/settings")).toEqual({ method: "settings", input: {} });
    expect(bridgeCallFor("/api/v1/settings/import")).toEqual({
      method: "importPreview",
      input: {},
    });
  });

  it("turns the quota refresh and the four writes into the bodies their methods take", () => {
    expect(bridgeCallFor("/api/v1/quota", { method: "POST", body: "{}" })).toEqual({
      method: "quota",
      input: { refresh: true },
    });
    expect(
      bridgeCallFor("/api/v1/analytics/refresh", {
        method: "POST",
        body: JSON.stringify({ range: "30d" }),
      }),
    ).toEqual({ method: "analyticsRefresh", input: { range: "30d" } });
    expect(bridgeCallFor("/api/v1/settings/open", { method: "POST", body: "{}" })).toEqual({
      method: "openSettingsFile",
      input: {},
    });
    expect(
      bridgeCallFor("/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ patch: { "dashboard.range": "7d" }, expectedRevision: "r1" }),
      }),
    ).toEqual({
      method: "saveSettings",
      input: { patch: { "dashboard.range": "7d" }, expectedRevision: "r1" },
    });
    expect(
      bridgeCallFor("/api/v1/visibility", {
        method: "PUT",
        body: JSON.stringify({ hiddenCards: [], hiddenRows: ["x"], expectedRevision: "r2" }),
      }),
    ).toEqual({
      method: "saveVisibility",
      input: { hiddenCards: [], hiddenRows: ["x"], expectedRevision: "r2" },
    });
    expect(
      bridgeCallFor("/api/v1/imported-history/delete", {
        method: "POST",
        body: JSON.stringify({ harness: "codex" }),
      }),
    ).toEqual({ method: "deleteImportedHistory", input: { harness: "codex" } });
  });

  it("reads a grouped analytics URL back into the one query the method takes", () => {
    expect(bridgeCallFor("/api/v1/models?range=7d")).toEqual({
      method: "groups",
      input: { range: "7d", dimension: "model" },
    });
    expect(bridgeCallFor("/api/v1/providers?range=30d")).toEqual({
      method: "groups",
      input: { range: "30d", dimension: "provider" },
    });
    const known = encodeAnalyticsEntityToken({ kind: "known", id: "anthropic/claude" });
    // A filtered model read groups by provider unless the URL says otherwise.
    expect(bridgeCallFor(`/api/v1/models/${known}?range=7d`)).toEqual({
      method: "groups",
      input: {
        range: "7d",
        dimension: "provider",
        filter: { dimension: "model", identity: { kind: "known", id: "anthropic/claude" } },
      },
    });
    // An explicit grouping keeps the query the URL carried.
    expect(bridgeCallFor(`/api/v1/models/${known}?range=7d&group=model`)).toEqual({
      method: "groups",
      input: {
        range: "7d",
        dimension: "model",
        filter: { dimension: "model", identity: { kind: "known", id: "anthropic/claude" } },
      },
    });
    // An entity token that does not decode is not a widening opportunity.
    expect(bridgeCallFor("/api/v1/models/%2F?range=7d")).toBeUndefined();
  });

  it("answers the view advisory locally, because the window already holds both scopes", () => {
    expect(
      bridgeCallFor("/api/v1/view", { method: "PUT", body: JSON.stringify({ scope: "usage" }) }),
    ).toBeUndefined();
    expect(
      bridgeCallFor("/api/v1/view", { method: "PUT", body: JSON.stringify({ scope: "quota" }) }),
    ).toEqual({ view: "quota" });
  });

  it("leaves every path it does not know unanswered", () => {
    expect(bridgeCallFor("/api/v1/secret")).toBeUndefined();
    expect(bridgeCallFor("/api/rpc/opencode-quota-gui.dashboard/health")).toBeUndefined();
    expect(bridgeCallFor("/assets/providers/anthropic.svg")).toBeUndefined();
    expect(bridgeCallFor("/quota")).toBeUndefined();
    expect(bridgeCallFor("/api/v1/settings", { method: "DELETE" })).toBeUndefined();
    // A body the client never sends: not a JSON object, so not a call.
    expect(bridgeCallFor("/api/v1/settings", { method: "PUT", body: "not json" })).toEqual({
      method: "saveSettings",
      input: undefined,
    });
  });

  it("reports the bridge absent outside an embed", () => {
    expect(hasEmbedBridge()).toBe(false);
  });
});
