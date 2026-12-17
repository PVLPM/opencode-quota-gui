/**
 * The read tokens a view keys its work on.
 *
 * The GUI has no snapshot store of its own: a view reads through the RPC seam
 * and puts a token's version in `view.Memo`. A token is bumped only by an event
 * that invalidated what it stands for, so an unchanged frame costs no read.
 *
 * The mapping is the dashboard's own:
 * - `settings.changed` invalidates the usage the settings shape (ranges,
 *   visibility, alert policy) and the settings snapshot;
 * - `quota.changed` invalidates quota and the usage built on it, plus the
 *   history when the write touched local usage history;
 * - any other topic is session activity: analytics and drill-down only.
 *
 * RPC events are live-only, so a reconnect bumps every token; `lifecycle`
 * owns that call.
 */
import type { DashboardEvent } from "../../contracts/dashboard.js";

/** One unit a view re-reads when its version changes. */
export type DataReadTopic = "quota" | "usage" | "history" | "settings" | "analytics" | "drilldown";

/** Every topic, in a stable order: version strings and memos never reorder. */
export const DATA_READ_TOPICS: readonly DataReadTopic[] = [
  "quota",
  "usage",
  "history",
  "settings",
  "analytics",
  "drilldown",
];

const QUOTA_CHANGED: readonly DataReadTopic[] = ["quota", "usage"];
const QUOTA_HISTORY_CHANGED: readonly DataReadTopic[] = ["quota", "usage", "history"];
const SETTINGS_CHANGED: readonly DataReadTopic[] = ["usage", "settings"];
const ACTIVITY_CHANGED: readonly DataReadTopic[] = ["analytics", "drilldown"];

/** The topics one invalidation event invalidates. */
function topicsFor(event: DashboardEvent): readonly DataReadTopic[] {
  switch (event.topic) {
    case "settings.changed":
      return SETTINGS_CHANGED;
    case "quota.changed":
      return event.scope === "usage-history" ? QUOTA_HISTORY_CHANGED : QUOTA_CHANGED;
    default:
      // `sessions.changed`, and any topic a later contract adds: activity data
      // never invalidates quota, which only the server's own quota event does.
      return ACTIVITY_CHANGED;
  }
}

export interface DataTokens {
  /** Adds 1 to the counters `event` invalidates. */
  invalidate(event: DashboardEvent): void;
  /** Adds 1 to every counter: events are live-only, so a reconnect re-reads all. */
  bumpAll(): void;
  /**
   * The topic's version counter, for a caller that has to compare one reading
   * with another. `version` below is what every view uses in a memo, so this is
   * a seam rather than a production path.
   */
  count(topic: DataReadTopic): number;
  /**
   * A `view.Memo` version covering `topics`, or every topic when it is omitted.
   * It is canonical: the same set always reads the same, whatever the order it
   * was named in.
   */
  version(topics?: readonly DataReadTopic[]): string;
}

export function createDataTokens(): DataTokens {
  const counts: Record<DataReadTopic, number> = {
    quota: 0,
    usage: 0,
    history: 0,
    settings: 0,
    analytics: 0,
    drilldown: 0,
  };

  return {
    invalidate(event) {
      for (const topic of topicsFor(event)) counts[topic] += 1;
    },

    bumpAll() {
      for (const topic of DATA_READ_TOPICS) counts[topic] += 1;
    },

    count: (topic) => counts[topic],

    version(topics) {
      const covered = topics ?? DATA_READ_TOPICS;
      const parts: string[] = [];
      for (const topic of DATA_READ_TOPICS) {
        if (!covered.includes(topic)) continue;
        parts.push(`${topic}:${counts[topic]}`);
      }
      return parts.join("|");
    },
  };
}
