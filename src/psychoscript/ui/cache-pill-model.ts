/**
 * The composer cache pill's model, ported from v1.4.0.
 *
 * Every string the pill shows is decided here, from one
 * `CacheObserverClassification` and the current instant: the countdown, the
 * observed share, the reuse word, the tone, and the sentences the popover adds.
 * Nothing here reads a clock, a service or a store, so the label the window
 * draws can be pinned to the numbers v1.4.0 drew from the same state — the port
 * is `74e8fcfd:src/native/cache-composer-pill.tsx:72-315` with the two window
 * seams in place of the two things the VM does not have:
 *
 * - the zone: v1.4.0 asked `Intl.DateTimeFormat().resolvedOptions().timeZone`
 *   (`…:65-70`), which the window's VM cannot run; `formatWallTime` takes the
 *   caller's offset seam instead and keeps the shared en-GB formatters.
 * - nothing else. The ratios, thresholds, words, units and detail vocabulary are
 *   v1.4.0's own, because the same runtime (`src/shared/cache-observer.ts`)
 *   produces them on both sides of the port.
 *
 * The one deliberate omission is `configuredTtlMs`: v1.4.0's production wiring
 * never asked for it (the window's runtime classifies with no route
 * configuration at all — `src/shared/cache-observer-ingestion.ts:471`), so the
 * countdown reads `ttlEstimate.deadlineAtMs`, which the observer derives from
 * the host's observed `session.cache.ttl` (`src/shared/cache-observer.ts:225-251`).
 */
import type { CacheObserverClassification } from "../../shared/cache-observer.js";
import type {
  CacheObserverChild,
  CacheObserverSessionMeta,
} from "../../shared/cache-observer-runtime.js";
import {
  formatClock,
  formatTimestamp,
  formatTimestampMinutes,
  type ZoneOffset,
} from "../../shared/date-format.js";
import { resolveProviderPresentation } from "../../ui/provider-catalog.js";

/** The popover's visible heading. The pill's own `title` names it for assistive technology. */
export const MENU_HEADING = "Cache observation";
/** The sentence a selected model that left the observed route carries. */
export const MISMATCH_DETAIL = "Selected model differs from the last observed route.";
export const WARMING_SEGMENT = " · Warming";
export const WARMING_SPOKEN = ", refreshed by OpenCode warming (inferred)";
/** The label a popover heading's own button carries. */
export const LEGEND_LABEL = "About cache observations";

/**
 * What the pill's `(i)` explains, once, instead of per state: v1.4.0's six-line
 * fieldset (`74e8fcfd:src/native/cache-composer-pill.tsx:1043-1060`).
 */
export const LEGEND_LINES: readonly string[] = Object.freeze([
  "TTL ~: estimated countdown from current settings, documentation, or observed reuse; not an authoritative expiry.",
  "Expiry counts from the last qualifying call's start.",
  "Cache: observed token share of the last completed primary call.",
  "Reuse share: Low reuse up to 50%, Partial reuse above 50% to under 90%, Hit 90% or more, Miss only for a confirmed zero. Unknown: missing, invalid, or a reported zero, which the host cannot tell from missing data.",
  "Current settings may differ from the call's route or settings. Prefix changes, eviction, or hidden warming can cause a miss.",
  "Colors: green within lifetime, yellow uncertain or near expiry, red expired or invalidated, grey unknown. Estimates, not guarantees.",
]);

/** Sanitize a title without shortening it past its fallback. */
export function safeTitle(title: string | undefined, fallback: string): string {
  const clean = (title ?? "")
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return clean || fallback;
}

/** Sanitize metadata without shortening the accessible value. */
export function safeSegment(value: string | undefined): string | undefined {
  const clean = (value ?? "")
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean) return undefined;
  return clean;
}

/**
 * One row's model, as v1.4.0's `NativeModelIdentityLabel` drew it.
 *
 * `ModelIdentityMark` (`74e8fcfd:src/ui/components/model-identity-mark.tsx`)
 * draws a known provider's mark and the bare `model#effort` beside it, keeps
 * the whole `provider/model#effort` text for a provider it has no mark for, and
 * names both by that whole text. The pill reached it through
 * `74e8fcfd:src/native/model-identity.tsx`, which took the mark from the
 * provider catalog.
 */
export interface CachePillModelIdentity {
  /** The catalog's mark name for the provider. */
  readonly logoKey: string;
  /** `provider/model#variant`: the tooltip, and the accessible name with a mark. */
  readonly full: string;
  /** `model#variant`: what the row draws beside a mark. */
  readonly short: string;
  /** `Provider: provider/model#variant`: what a mark says to assistive technology. */
  readonly spoken: string;
  /** Whether the catalog has a specific mark for this provider. */
  readonly hasMark: boolean;
}

export function modelIdentity(
  meta: CacheObserverSessionMeta | undefined,
): CachePillModelIdentity | undefined {
  const provider = safeSegment(meta?.model?.providerID);
  const modelId = safeSegment(meta?.model?.id);
  if (provider === undefined || modelId === undefined) return undefined;
  const effort = safeSegment(meta?.model?.variant);
  const suffix = effort === undefined ? "" : `#${effort}`;
  // Exact raw id in, exact raw id out: the catalog only decides the mark and
  // the label, never the identity a row or a route token carries.
  const presentation = resolveProviderPresentation(provider);
  return {
    logoKey: presentation.logoKey,
    full: `${provider}/${modelId}${suffix}`,
    short: `${modelId}${suffix}`,
    spoken: `${presentation.label}: ${provider}/${modelId}${suffix}`,
    hasMark: presentation.hasSpecificLogo,
  };
}

/** One row's model, as `provider/model#variant`, or nothing when either half is missing. */
export function sessionModel(meta: CacheObserverSessionMeta | undefined): string | undefined {
  return modelIdentity(meta)?.full;
}

/**
 * A 24-hour clock time in the given zone, through the product's en-GB
 * formatters, never the locale's 12-hour default. A time on another day also
 * carries its date, so a stale expiry is never read as today's.
 */
export function formatWallTime(
  ms: number | undefined,
  nowMs: number,
  offsetAt: ZoneOffset,
): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  const dayOf = (at: number) => formatTimestamp(at, offsetAt).split(", ")[0];
  return dayOf(ms) === dayOf(nowMs)
    ? formatClock(ms, offsetAt)
    : formatTimestampMinutes(ms, offsetAt);
}

/**
 * Compact clock for the pill label and popup value: `M:SS` below an hour and
 * `H:MM:SS` at an hour or more, minutes and seconds zero-padded, hours unbounded.
 */
function ttlUnits(ms: number): { hours: number; minutes: number; seconds: number } {
  const totalSeconds = Math.ceil(ms / 1000);
  return {
    hours: Math.floor(totalSeconds / 3600),
    minutes: Math.floor((totalSeconds % 3600) / 60),
    seconds: totalSeconds % 60,
  };
}

function formatTtlClock(ms: number): string {
  const { hours, minutes, seconds } = ttlUnits(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/**
 * Whole-second countdown text for assistive technology: `1h 25m 30s`,
 * `4m 30s`, `9s`. A partial second rounds up, so the last second still
 * reads "1s" until the deadline itself.
 */
function formatTtlSpoken(ms: number): string {
  const { hours, minutes, seconds } = ttlUnits(ms);
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * One value in three forms: `label` for the collapsed pill, `short` for the
 * popup rows (values only, the legend names them), and `spoken` for assistive
 * technology. A missing value is a dash in the pill and the word "unknown" in
 * the rows, so it stays legible without its label.
 */
export interface CachePillMetric {
  readonly label: string;
  readonly short: string;
  readonly spoken: string;
}

export interface CachePillTtl extends CachePillMetric {
  readonly expired: boolean;
}

export function ttlMetric(deadlineAtMs: number | undefined, nowMs: number): CachePillTtl {
  if (deadlineAtMs === undefined) {
    return { label: "TTL —", short: "unknown", spoken: "TTL unavailable", expired: false };
  }
  if (deadlineAtMs <= nowMs) {
    const elapsedMs = Math.floor((nowMs - deadlineAtMs) / 1000) * 1000;
    const elapsed = formatTtlClock(elapsedMs);
    return {
      label: `Expired ~${elapsed} ago`,
      short: `Expired ~${elapsed} ago`,
      spoken: `TTL expired about ${formatTtlSpoken(elapsedMs)} ago, estimated`,
      expired: true,
    };
  }
  const remaining = formatTtlClock(deadlineAtMs - nowMs);
  return {
    label: `TTL ~${remaining}`,
    short: `~${remaining}`,
    spoken: `TTL about ${formatTtlSpoken(deadlineAtMs - nowMs)}, estimated`,
    expired: false,
  };
}

export type CacheReuseWord = "Miss" | "Low reuse" | "Partial reuse" | "Hit" | "Unknown";

/**
 * Cache reuse efficiency category from the unrounded cache-read share (0..1) of
 * the last completed primary call. These are reuse bands, not provider
 * cache-hit semantics: a small positive read is a technical hit but is labelled
 * Low reuse. `Miss` needs an independently confirmed zero; OpenCode reports
 * missing cache usage as 0, so no caller can confirm one today and a plain zero
 * stays Unknown.
 */
export function classifyCacheReuse(ratio: unknown, confirmedZero = false): CacheReuseWord {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return "Unknown";
  }
  if (ratio === 0) return confirmedZero ? "Miss" : "Unknown";
  if (ratio <= 0.5) return "Low reuse";
  if (ratio < 0.9) return "Partial reuse";
  return "Hit";
}

/** Percent text; a positive share that would round to a false 0.00% shows as <0.01%. */
export function formatCachePercent(ratio: number): string {
  const text = (ratio * 100).toFixed(2);
  return ratio > 0 && text === "0.00" ? "<0.01%" : `${text}%`;
}

export function cacheMetric(percent: string | undefined, word: CacheReuseWord): CachePillMetric {
  if (percent === undefined) {
    return { label: "Cache unknown", short: "unknown", spoken: "Cache unknown" };
  }
  return {
    label: `Cache ${percent} · ${word}`,
    short: `${percent} · ${word}`,
    spoken: `Cache ${percent}, ${word.toLowerCase()}`,
  };
}

/**
 * The estimated deadline a countdown shows. It is the observer's last observed
 * estimate; host-event coverage does not suppress it.
 */
export function countdownDeadline(
  observed: CacheObserverClassification | undefined,
): number | undefined {
  const deadline = observed?.ttlEstimate?.deadlineAtMs;
  if (typeof deadline !== "number" || !Number.isFinite(deadline)) return undefined;
  return deadline;
}

/** The next instant at which the displayed whole second of a live countdown changes. */
export function nextCountdownBoundary(deadlineAtMs: number, nowMs: number): number {
  if (deadlineAtMs <= nowMs)
    return deadlineAtMs + (Math.floor((nowMs - deadlineAtMs) / 1000) + 1) * 1000;
  const wholeSecondsLeft = Math.ceil((deadlineAtMs - nowMs) / 1000);
  return deadlineAtMs - (wholeSecondsLeft - 1) * 1000;
}

/** The traffic-light tone of one classification; every colour is an estimate. */
function toneOf(
  observed: CacheObserverClassification | undefined,
  expired: boolean,
  reuseUncertain: boolean,
): Tone | undefined {
  if (expired) return "danger";
  if (reuseUncertain) return "warning";
  if (observed?.color === "green") return "success";
  if (observed?.color === "yellow") return "warning";
  if (observed?.color === "red") return "danger";
  return undefined;
}

export interface CachePillPresentationOptions {
  /** The observation is prior cache reads whose reuse the window cannot confirm. */
  readonly reuseUncertain?: boolean;
  /** The session's own status is `busy`: a step in flight hides Warming. */
  readonly busy?: boolean;
  /** The deadline the countdown shows. */
  readonly countdownAtMs?: number;
  /** The instant the label is drawn at. */
  readonly nowMs?: number;
  /** The zone wall-clock times are written in; UTC when the caller has none. */
  readonly offsetAt?: ZoneOffset;
}

/** Everything the pill and its popover draw about one session. */
export interface CachePillPresentation {
  readonly tone: Tone | undefined;
  readonly percent: string | undefined;
  readonly ttl: CachePillTtl;
  readonly cache: CachePillMetric;
  readonly detail: string | undefined;
  readonly expiry: string | undefined;
  readonly basis: string | undefined;
  readonly source: string | undefined;
  readonly warming: boolean;
}

/**
 * The traffic-light presentation of one classification. Colors render as
 * estimated states — green is a best-effort estimate within a configured or
 * documented retention window, never a claim about the provider's physical cache.
 */
export function presentation(
  observed: CacheObserverClassification | undefined,
  options: CachePillPresentationOptions = {},
): CachePillPresentation {
  const {
    reuseUncertain = false,
    busy = false,
    countdownAtMs,
    nowMs = 0,
    offsetAt = () => 0,
  } = options;
  const ttl = ttlMetric(countdownAtMs, nowMs);
  const tone = toneOf(observed, ttl.expired, reuseUncertain);
  const ratio = observed?.primaryCacheReadRatio?.value;
  const observedAt = observed?.primaryCacheReadRatio?.observedAtMs;
  const percent =
    typeof ratio === "number" &&
    Number.isFinite(ratio) &&
    ratio >= 0 &&
    ratio <= 1 &&
    typeof observedAt === "number" &&
    Number.isFinite(observedAt)
      ? formatCachePercent(ratio)
      : undefined;
  const cache = cacheMetric(percent, classifyCacheReuse(ratio));
  // The popover keeps the state, expiry, basis and cache share. Assumptions and
  // the start of the qualifying call are general caveats, explained under (i).
  const observedWhen = formatWallTime(observedAt, nowMs, offsetAt);
  const estimate = reuseUncertain ? undefined : observed?.ttlEstimate;
  const anchored = estimate?.anchor === "warming-inferred";
  // Warming is only possible while idle: a step in flight hides it.
  const warming = anchored && !busy;
  const warmedAt = anchored ? estimate?.anchorAtMs : undefined;
  const warmedWhen =
    typeof warmedAt === "number" && (observedAt === undefined || warmedAt > observedAt)
      ? formatWallTime(warmedAt, nowMs, offsetAt)
      : undefined;
  const source =
    percent === undefined
      ? undefined
      : warmedWhen !== undefined
        ? `${cache.label} · OpenCode warming ${warmedWhen} (inferred)`
        : observedWhen === undefined
          ? cache.label
          : `${cache.label} · last completed call ${observedWhen}`;
  const detail = reuseUncertain
    ? "Prior cache reads; reuse uncertain"
    : ttl.expired
      ? "Estimated retention elapsed"
      : detailFor(observed);
  const expiryTime = formatWallTime(estimate?.deadlineAtMs, nowMs, offsetAt);
  const expiry = expiryTime === undefined ? undefined : `Estimated expiry ${expiryTime}`;
  const basisSource = safeSegment(estimate?.source);
  const basis =
    basisSource === undefined
      ? undefined
      : `Basis · ${basisSource}${
          estimate?.kind === undefined
            ? ""
            : ` (${estimate.kind === "fallback" ? "fallback estimate" : estimate.kind})`
        }`;
  return { tone, percent, ttl, cache, detail, expiry, basis, source, warming };
}

export function detailFor(observed: CacheObserverClassification | undefined): string | undefined {
  switch (observed?.reason) {
    case "known-invalidation":
      return "Invalidation observed";
    case "estimated-ttl-expired":
    case "ttl-expired":
      return "Estimated retention elapsed";
    case "estimated-ttl-near-expiry":
      return "Estimated near expiry";
    case "estimated-reuse-within-ttl":
    case "estimated-write-within-ttl":
    case "estimated-within-ttl":
      return "Estimated within retention";
    case "assumed-route-risk":
      return "Retention assumed, not verified";
    case "ambiguous-invocation":
      return "Latest call could not confirm reuse";
    case "out-of-order-invocation":
      return "Call order could not be confirmed";
    case "compaction-boundary-uncertain":
      return "Compaction changed the context";
    case "history-truncated":
      return "Cache history is incomplete";
    case "observation-gap":
      return "Event coverage was interrupted";
    case "route-unverified":
      return "Route not verified";
    case "dispatch-time-unavailable":
      return "Reuse observed · start time unknown";
    case "invalidation-unverified":
    case "ttl-unverified":
      return "Reuse not verified";
    case "observed-reuse-with-active-ttl":
    case "observed-write-with-active-ttl":
      return "Reuse observed";
    default:
      // Insufficient evidence stays a plain unknown dot; absence of evidence
      // is not a warning and needs no bubble.
      return undefined;
  }
}

/** Most recent activity last, so the newest child sits directly above the divider. */
export function compareChildActivity(
  left: CacheObserverChild,
  right: CacheObserverChild,
  activityOf: (sessionId: string) => number,
): number {
  const leftAt = activityOf(left.sessionId);
  const rightAt = activityOf(right.sessionId);
  if (leftAt !== rightAt) return leftAt - rightAt;
  return left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0;
}
