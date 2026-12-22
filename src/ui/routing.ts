import {
  decodeAnalyticsEntityToken,
  encodeAnalyticsEntityToken,
} from "../contracts/analytics-entity";
import type { AnalyticsDimension, AnalyticsEntityIdentity } from "../contracts/dashboard";
import { DEFAULT_RANGE_KEY, isRangeKey, type RangeKey } from "../contracts/ranges";
import { isUsageRangeKey, type UsageRangeKey } from "../contracts/usage";

/**
 * History routing and range persistence. Analytics, Inference, both group details
 * and Project carry a range query; Session stays deliberately range-free. An
 * explicit URL range wins over the remembered browser range.
 */

export const RANGE_STORAGE_KEY = "opencode-quota-gui.range";

export type Route =
  | { name: "home" }
  /** Quota-area observation history; its own range vocabulary, never Analytics RangeKey. */
  | { name: "usage"; usageRange: UsageRangeKey }
  | { name: "analytics" }
  | { name: "models"; dimension: AnalyticsDimension }
  | { name: "model"; identity: AnalyticsEntityIdentity; modelsGroup?: AnalyticsDimension }
  | { name: "provider"; identity: AnalyticsEntityIdentity; modelsGroup?: AnalyticsDimension }
  | { name: "project"; projectId: string }
  /** `individual` opens the session's own analytics instead of a project root's tree chart. */
  | { name: "session"; sessionId: string; individual?: boolean }
  | { name: "settings" }
  | { name: "not-found"; path: string };

export interface Location {
  route: Route;
  range: RangeKey;
}

/** Ranges are persisted per browser; a corrupt or absent value falls back to the default. */
export function readStoredRange(storage: Pick<Storage, "getItem"> | undefined): RangeKey {
  if (!storage) return DEFAULT_RANGE_KEY;
  try {
    const value = storage.getItem(RANGE_STORAGE_KEY);
    return isRangeKey(value) ? value : DEFAULT_RANGE_KEY;
  } catch {
    return DEFAULT_RANGE_KEY;
  }
}

export function writeStoredRange(
  storage: Pick<Storage, "setItem"> | undefined,
  range: RangeKey,
): void {
  if (!storage) return;
  try {
    storage.setItem(RANGE_STORAGE_KEY, range);
  } catch {
    // A blocked storage area costs persistence, never the session.
  }
}

function decodeTokenSegment(segment: string): AnalyticsEntityIdentity | undefined {
  try {
    return decodeAnalyticsEntityToken(decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/** Only an exact group token is explicit; absent or invalid leaves the route default. */
function readModelsGroup(value: string | null): AnalyticsDimension | undefined {
  return value === "model" || value === "provider" ? value : undefined;
}

function decodeSegment(segment: string): string | undefined {
  try {
    const decoded = decodeURIComponent(segment);
    if (
      decoded.length === 0 ||
      decoded.length > 256 ||
      decoded.includes("\\") ||
      [...decoded].some((char) => (char.codePointAt(0) ?? 0) < 32 || char === "\u007f") ||
      decoded.split("/").some((part) => part === "." || part === "..") ||
      /\.(?:html|css|js|map|svg|woff2?|ttf)\/*$/i.test(decoded)
    )
      return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

/**
 * Parses a clean path. A legacy session range can be remembered during startup
 * migration, but is never emitted in a canonical session URL or used for data.
 */
export function parseLocation(pathWithQuery: string, fallbackRange: RangeKey): Location {
  const [path = "", query = ""] = pathWithQuery.split("?");
  const params = new URLSearchParams(query);
  const requested = params.get("range");
  // Usage owns the `range` query on its own path, so selecting a history range
  // never rewrites the remembered Analytics range.
  const isUsagePath = path === "/usage";
  const range: RangeKey = !isUsagePath && isRangeKey(requested) ? requested : fallbackRange;
  const modelsGroup = readModelsGroup(params.get("group"));

  if (path === "/" || path === "/quota") return { route: { name: "home" }, range };
  if (isUsagePath) {
    const usageRange: UsageRangeKey = isUsageRangeKey(requested) ? requested : "current";
    return { route: { name: "usage", usageRange }, range };
  }
  if (path === "/analytics") {
    return { route: { name: "analytics" }, range };
  }
  if (path === "/models") {
    return { route: { name: "models", dimension: modelsGroup ?? "provider" }, range };
  }
  if (path === "/settings") {
    return { route: { name: "settings" }, range };
  }
  const entityMatch = /^\/(model|provider)\/([^/]+)$/.exec(path);
  if (entityMatch) {
    const identity = decodeTokenSegment(entityMatch[2] ?? "");
    if (identity !== undefined) {
      const origin = modelsGroup === undefined ? {} : { modelsGroup };
      return {
        route:
          entityMatch[1] === "model"
            ? { name: "model", identity, ...origin }
            : { name: "provider", identity, ...origin },
        range,
      };
    }
    return { route: { name: "not-found", path }, range };
  }
  const match = /^\/(project|session)\/([^/]+)$/.exec(path);
  const id = match ? decodeSegment(match[2] ?? "") : undefined;
  if (match && id !== undefined) {
    if (match[1] === "project") {
      return { route: { name: "project", projectId: id }, range };
    }
    return {
      route:
        params.get("view") === "individual"
          ? { name: "session", sessionId: id, individual: true }
          : { name: "session", sessionId: id },
      range,
    };
  }
  return { route: { name: "not-found", path }, range };
}

/** Builds a clean URL, keeping non-range-scoped routes query-free. */
export function formatPath(route: Route, range: RangeKey): string {
  const suffix = `?range=${range}`;
  // Provider is the canonical Inference default, so only an explicit model
  // grouping needs the parameter. Detail routes keep any explicit origin.
  const modelsGroupSuffix = (group: AnalyticsDimension | undefined): string =>
    group === "model" ? "&group=model" : "";
  // A detail page keeps its explicit origin group, including the model
  // default, so browser back and the Inference breadcrumb return to the same list.
  const detailGroupSuffix = (group: AnalyticsDimension | undefined): string =>
    group === undefined ? "" : `&group=${group}`;
  switch (route.name) {
    case "home":
      return "/quota";
    case "usage":
      return route.usageRange === "current" ? "/usage" : `/usage?range=${route.usageRange}`;
    case "analytics":
      return `/analytics${suffix}`;
    case "models":
      return `/models${suffix}${modelsGroupSuffix(route.dimension)}`;
    case "model":
      return `/model/${encodeAnalyticsEntityToken(route.identity)}${suffix}${detailGroupSuffix(route.modelsGroup)}`;
    case "provider":
      return `/provider/${encodeAnalyticsEntityToken(route.identity)}${suffix}${detailGroupSuffix(route.modelsGroup)}`;
    case "project":
      return `/project/${encodeURIComponent(route.projectId)}${suffix}`;
    case "session":
      return `/session/${encodeURIComponent(route.sessionId)}${
        route.individual ? "?view=individual" : ""
      }`;
    case "settings":
      return "/settings";
    default:
      return "/quota";
  }
}

/** Pure startup migration; the shell applies the result with replaceState once. */
export function canonicalizeLocation(
  browser: Pick<globalThis.Location, "pathname" | "search" | "hash">,
  fallbackRange: RangeKey,
): { location: Location; path: string } {
  const input =
    browser.pathname === "/" && browser.hash.startsWith("#/")
      ? browser.hash.slice(1)
      : browser.pathname + browser.search;
  const location = parseLocation(input, fallbackRange);
  return {
    location,
    path:
      location.route.name === "not-found"
        ? browser.pathname + browser.search
        : formatPath(location.route, location.range),
  };
}

/** True for routes whose data is range-scoped, so a range change refetches only those. */
export function routeUsesRange(route: Route): boolean {
  return (
    route.name === "analytics" ||
    route.name === "models" ||
    route.name === "model" ||
    route.name === "provider" ||
    route.name === "project"
  );
}

/**
 * The Inference grouping a route navigates back to. A detail URL without an
 * explicit `group` falls back to that entity's own listing, so a direct
 * provider link opens the provider grouping and never inherits an unrelated
 * remembered grouping.
 */
export function modelsGroupForRoute(route: Route): AnalyticsDimension | undefined {
  if (route.name === "models") return route.dimension;
  if (route.name === "model") return route.modelsGroup ?? "model";
  if (route.name === "provider") return route.modelsGroup ?? "provider";
  return undefined;
}

/**
 * The session page is deliberately range-free (R25–R27): it always shows the
 * opened session and every descendant, so the selector is hidden and a range
 * change never touches session queries.
 */
export function routeShowsRangeSelector(route: Route): boolean {
  return routeUsesRange(route);
}
