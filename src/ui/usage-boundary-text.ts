import { formatClock, formatDay, formatPercentExact } from "./format";
import type { UsageBoundaryMarker } from "./usage-step-geometry";

/**
 * The plain words one boundary event is inspected with: what happened, when,
 * and what changed when the marker's own evidence holds it. It never names a
 * plan hash, an account or a provider id.
 */
export interface UsageBoundaryEventText {
  title: string;
  when: string;
  detail?: string;
}

function dayClock(ms: number, timeZone: string): string {
  return `${formatDay(ms, timeZone)} ${formatClock(ms, timeZone)}`;
}

function whenText(marker: UsageBoundaryMarker, timeZone: string): string {
  if (marker.atMs !== undefined) return dayClock(marker.atMs, timeZone);
  if (marker.fromMs === undefined || marker.toMs === undefined) return "time unknown";
  // A zero-length gap is one instant, never "between X and X".
  if (marker.fromMs === marker.toMs) return dayClock(marker.fromMs, timeZone);
  const sameDay = formatDay(marker.fromMs, timeZone) === formatDay(marker.toMs, timeZone);
  const from = sameDay ? formatClock(marker.fromMs, timeZone) : dayClock(marker.fromMs, timeZone);
  const to = sameDay ? formatClock(marker.toMs, timeZone) : dayClock(marker.toMs, timeZone);
  return `between ${from} and ${to}`;
}

function balanceText(marker: UsageBoundaryMarker): string | undefined {
  const before = marker.previousRemainingPercent;
  const after = marker.nextRemainingPercent;
  if (before === undefined || after === undefined) return undefined;
  // Exact: two balances a hundredth apart must never read the same.
  return `remaining ${formatPercentExact(before)} → ${formatPercentExact(after)}`;
}

export function boundaryEventText(
  marker: UsageBoundaryMarker,
  timeZone: string,
): UsageBoundaryEventText {
  const when = whenText(marker, timeZone);
  switch (marker.boundary) {
    case "reset":
      return marker.atMs === undefined
        ? { title: "Reset", when, detail: "Reset time unknown." }
        : { title: "Reset", when, detail: "A new quota window started." };
    case "replenished": {
      const balance = balanceText(marker);
      return {
        title: "Replenished",
        when,
        detail:
          balance === undefined
            ? "The allowance rose without a proven reset."
            : `The allowance rose without a proven reset (${balance}).`,
      };
    }
    case "identity-change": {
      if (marker.change === "plan") {
        return { title: "Plan changed", when, detail: "The reported plan changed." };
      }
      if (marker.change === "capacity") {
        return {
          title: "Limit or unit changed",
          when,
          detail: "The window's limit or unit changed.",
        };
      }
      return {
        title: "Identity change",
        when,
        detail: "The window's identity changed; the data does not say which part.",
      };
    }
    default: {
      const balance = balanceText(marker);
      if (marker.atMs !== undefined) {
        return { title: "Uncertain boundary", when, detail: "Readings disagreed at this time." };
      }
      // One sentence for every cause this link can have: a reset whose time is
      // missing, and an account whose continuity is unconfirmed, are not told
      // apart by the data, so neither is claimed.
      return {
        title: "Uncertain boundary",
        when,
        detail:
          balance === undefined
            ? "The two readings cannot be compared, so nothing is claimed about what changed between them."
            : `The two readings cannot be compared, so nothing is claimed about what changed between them (${balance}).`,
      };
    }
  }
}
