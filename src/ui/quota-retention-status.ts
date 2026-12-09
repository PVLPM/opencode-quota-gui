import type { ProviderCard } from "../contracts/dashboard";
import { isTransientProviderFailureCategory } from "../contracts/provider-failure.js";

type CardError = ProviderCard["errors"][number];

/**
 * A cooldown/transient outcome made no fresh request or may recover on its own.
 *
 * These are the errors a retained card keeps off its face: the rows stay and the
 * header marker carries the reason instead.
 */
export function isMutedPollError(error: CardError): boolean {
  return (
    error.attemptOutcome === "cooldown" ||
    error.attemptOutcome === "transient" ||
    isTransientProviderFailureCategory(error.failureCategory)
  );
}

/**
 * The short reason kept in the header marker. It comes from the safe category the
 * source assigned, never from provider text: the precise message stays in the
 * full error block, which only appears when no measurement is left to show.
 */
export function retainedFailureReason(error: CardError): string {
  if (error.attemptOutcome === "cooldown") return "Usage request paused after a rate limit";
  switch (error.failureCategory) {
    case "credentials":
      return "Provider rejected the credential";
    case "discovery":
      return "Provider discovery failed";
    case "local":
      return "Local source unavailable";
    default:
      return "Provider unavailable";
  }
}

function formatShortDuration(ms: number, roundUp: boolean): string {
  const seconds = roundUp
    ? Math.max(1, Math.ceil(Math.max(0, ms) / 1_000))
    : Math.max(0, Math.floor(Math.max(0, ms) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

/** How long ago this measurement was taken, or undefined when it carries no time. */
function formatUpdatedAge(observedAtIso: string | undefined, nowMs: number): string | undefined {
  if (observedAtIso === undefined) return undefined;
  const observedAtMs = Date.parse(observedAtIso);
  if (!Number.isFinite(observedAtMs) || observedAtMs > nowMs) return undefined;
  return `Updated ${formatShortDuration(nowMs - observedAtMs, false)} ago`;
}

/**
 * The one line a retained card shows in its header marker: the concise reason,
 * when the measurement it keeps was taken, and when the next attempt is due. It
 * returns undefined once nothing is being retained, so a recovered card carries
 * no marker at all.
 */
export function retainedStatusText(params: {
  errors: readonly CardError[];
  observedAtIso: string | undefined;
  nowMs: number;
}): string | undefined {
  const muted = params.errors.filter(isMutedPollError);
  if (muted.length === 0) return undefined;
  const retryAtMs = muted
    .map((error) => error.retryAtMs)
    .filter((value): value is number => value !== undefined && value > params.nowMs)
    .sort((left, right) => left - right)[0];
  const parts = [
    retainedFailureReason(muted[0]),
    formatUpdatedAge(params.observedAtIso, params.nowMs),
    retryAtMs === undefined
      ? undefined
      : `Next attempt in ${formatShortDuration(retryAtMs - params.nowMs, true)}`,
  ].filter((part): part is string => part !== undefined);
  return parts.join(" · ");
}
