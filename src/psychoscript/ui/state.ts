/**
 * The window's reads.
 *
 * Reads are invalidation-driven, never polled: a read starts when the topics it
 * covers moved since the last one, its coverage keeps everything a frame asked
 * for (so a frame can never make the next one ask again), and a settle asks the
 * window to draw again instead of a timer asking the server again.
 */
import type { QuotaSnapshot, SettingsSnapshot } from "../../contracts/dashboard.js";
import type { GuiData } from "../data/index.js";
import type { ReadFailure, ReadOutcome } from "../data/rpc.js";
import type { DataReadTopic, DataTokens } from "../data/tokens.js";

/** How far a read has come. `ready` with data is the only presentable state. */
type ReadStatus = "idle" | "loading" | "ready" | "failed";

interface TopicRead<Result> {
  status(): ReadStatus;
  /** The last successful answer; kept while a newer attempt is in flight. */
  data(): Result | undefined;
  /** The last attempt's failure, cleared by the next success. */
  failure(): ReadFailure | undefined;
  /**
   * The reconnect generation the last accepted answer belongs to.
   *
   * 1.4.0 kept the same number per read and per settings query: a value older
   * than the window's current reconnect epoch is what kept "Data may be stale"
   * up between the stream's return and the fresh numbers
   * (`74e8fcfd:src/ui/view-model.ts:233-241`, `src/ui/routes.tsx:143-155`,
   * `src/native/panel-state.ts:260-261`).
   */
  fresh(): number;
  /**
   * Whether a newer attempt is in flight over an answer already on screen.
   *
   * It is the state v1.4.0's queries called "refreshing": the read keeps
   * drawing its last answer while the next one is on its way, so the value is
   * not the loading frame and not a failure (`74e8fcfd:src/ui/routes.tsx:607-611`).
   * A read before its first answer is loading, never refreshing.
   */
  refreshing(): boolean;
  /**
   * Starts a read when the covered topics moved since the last one. Cheap and
   * synchronous: a render calls it every frame.
   */
  ensure(): void;
  /** Forces the next `ensure` to read again. */
  restart(): void;
  /** A `view.Memo` version covering the read's topics and its own attempts. */
  version(): string;
}

interface TopicReadOptions<Result> {
  readonly tokens: DataTokens;
  /**
   * The topics that invalidate this read.
   *
   * A function is a read whose coverage follows what is drawn: 1.4.0 mounted its
   * route queries with the route, so an event invalidated a route's answer only
   * while that route was the one on screen (`74e8fcfd:src/ui/routes.tsx:666-671`,
   * `74e8fcfd:src/native/panel-state.ts:153-172`). `ensure` and `version` ask it
   * on every call, so the frame after a change already covers the new topics.
   */
  readonly topics: readonly DataReadTopic[] | (() => readonly DataReadTopic[]);
  /**
   * The server generation this read belongs to. An answer from another one is
   * not this window's to draw: another server produced it, and the request that
   * carried it outlived the switch.
   */
  readonly epoch: () => number;
  /**
   * The reconnect generation a request belongs to. A request that started
   * before a reconnect cannot clear the stale mark a later frame draws; only a
   * read started under the current generation can.
   */
  readonly freshEpoch?: () => number;
  readonly load: () => Promise<ReadOutcome<Result>>;
  /** Asks the window to draw again once the read settles. */
  readonly fire: () => void;
}

function createTopicRead<Result>(options: TopicReadOptions<Result>): TopicRead<Result> {
  let status: ReadStatus = "idle";
  let data: Result | undefined;
  let failure: ReadFailure | undefined;
  /** Bumped by every settle and every forced restart, so a memo rebuilds. */
  let attempts = 0;
  let inFlight = false;
  /** The epoch the request in flight was started under. */
  let inFlightEpoch: number | undefined;
  /** The reconnect generation the request in flight was started under. */
  let inFlightFresh: number | undefined;
  /** The epoch the last accepted settle landed under. */
  let settledEpoch: number | undefined;
  /** Identifies the newest request, so a replaced one's settle is not read. */
  let request = 0;
  /**
   * The token counts the last request covered, one per topic.
   *
   * A read is current for the topics it is asked for when every one of them is
   * still at the count it was read at; a topic the request never covered is
   * absent and reads as uncovered. Coverage therefore grows and shrinks with the
   * topic set without asking again for what it already holds — a route that adds
   * a topic re-reads, one that drops a topic does not.
   */
  let coveredBy: ReadonlyMap<DataReadTopic, number> | undefined;
  /** The epoch and reconnect generation that coverage was recorded under. */
  let coveredEpoch: number | undefined;
  let coveredFresh: number | undefined;
  /** The reconnect generation the last accepted settle started under. */
  let fresh = 0;

  /** The topics the read covers right now; a fixed array is its own answer. */
  const topics = (): readonly DataReadTopic[] =>
    typeof options.topics === "function" ? options.topics() : options.topics;

  /** Whether the last request already covers these topics at these generations. */
  function covers(wanted: readonly DataReadTopic[], epoch: number, freshEpoch: number): boolean {
    if (coveredBy === undefined || coveredEpoch !== epoch || coveredFresh !== freshEpoch) {
      return false;
    }
    const covered = coveredBy;
    return wanted.every((topic) => covered.get(topic) === options.tokens.count(topic));
  }

  /** Whether what the read holds came from the server answering now. */
  function settled(): boolean {
    return settledEpoch !== undefined && settledEpoch === options.epoch();
  }

  /** Whether a request for the server answering now is in flight. */
  function requesting(): boolean {
    return inFlight && inFlightEpoch === options.epoch();
  }

  return {
    // What a read holds is only drawable while it belongs to the current
    // server: after a switch the previous answer is another server's, and the
    // view says it is reading rather than showing it.
    status: () => (settled() ? status : requesting() ? "loading" : "idle"),
    data: () => (settled() ? data : undefined),
    failure: () => (settled() ? failure : undefined),

    fresh: () => fresh,

    // An answer on screen plus a request for this server on its way: the value
    // stays drawn and is being updated, which is not the loading frame.
    refreshing: () => settled() && requesting(),

    ensure() {
      const epoch = options.epoch();
      const freshEpoch = options.freshEpoch?.() ?? 0;
      // A request from another server is not in flight here: it can never land
      // for this one, so it does not hold the read back. Nor does one that
      // started before the last reconnect: it cannot clear that generation's
      // stale mark, so a read that can starts beside it and replaces it.
      if (inFlight && inFlightEpoch === epoch && inFlightFresh === freshEpoch) return;
      // The epoch and the reconnect generation are part of what was covered: a
      // read started for another server is not an answer to this one, whatever
      // the tokens say, and one that predates a reconnect cannot clear the stale
      // mark a later frame draws.
      const wanted = topics();
      if (covers(wanted, epoch, freshEpoch)) return;
      coveredBy = new Map(wanted.map((topic) => [topic, options.tokens.count(topic)]));
      coveredEpoch = epoch;
      coveredFresh = freshEpoch;
      inFlight = true;
      inFlightEpoch = epoch;
      inFlightFresh = freshEpoch;
      request += 1;
      const mine = request;
      if (!settled()) status = "loading";
      void options.load().then(
        (outcome) => {
          // A settle from another server, or from a request a newer one
          // replaced, describes a window that no longer exists.
          if (mine !== request || epoch !== options.epoch()) return;
          inFlight = false;
          inFlightEpoch = undefined;
          inFlightFresh = undefined;
          settledEpoch = epoch;
          attempts += 1;
          // `=== false`, not `!outcome.ok`: the Psychoscript project is not
          // strict, and only an explicit comparison narrows the union.
          if (outcome.ok === false) {
            failure = outcome.error;
            status = "failed";
          } else {
            data = outcome.data;
            failure = undefined;
            // Only an answer that landed anchors the reconnect rule: 1.4.0's
            // fresh epoch moved when the query applied, not when it failed
            // (`74e8fcfd:src/ui/routes.tsx:392-396`,
            // `74e8fcfd:src/native/panel-state.ts:132-134`).
            fresh = freshEpoch;
            status = "ready";
          }
          try {
            options.fire();
          } catch {
            // A redraw the window has gone away from is not this read's error,
            // and a throw here would be an unobserved rejection.
          }
        },
        () => {
          if (mine !== request || epoch !== options.epoch()) return;
          inFlight = false;
          inFlightEpoch = undefined;
          inFlightFresh = undefined;
          settledEpoch = epoch;
          attempts += 1;
          failure = {
            kind: "unreachable",
            status: 0,
            message: "The read failed before it answered.",
          };
          status = "failed";
          try {
            options.fire();
          } catch {
            // As above: one late redraw never outlives the window.
          }
        },
      );
    },

    restart() {
      attempts += 1;
      coveredBy = undefined;
    },

    version() {
      return `${options.tokens.version(topics())}#${attempts}`;
    },
  };
}

/** The window's reads, one per unit a view draws. */
export interface SurfaceReads {
  /** The session header's mark strip: providers and their peak/off-peak state. */
  readonly quota: TopicRead<QuotaSnapshot>;
  /** Display settings the header reads its preferences from. */
  readonly settings: TopicRead<SettingsSnapshot>;
}

/**
 * The reads a window shares. They are created once and reused by every render,
 * so a strip frame and a page frame that need quota ask for it once.
 *
 * Every read carries the window's server epoch, so an answer that a switch
 * overtook is dropped instead of drawn (see `epoch.ts`); a per-key cache is not
 * needed here, because the only reads left are the ones every surface shares.
 */
export function createSurfaceReads(data: GuiData, fire: () => void): SurfaceReads {
  const epoch = () => data.epoch.current();
  /**
   * The reconnect generation, read when a request starts and remembered when it
   * lands: 1.4.0's fresh epoch per read (`74e8fcfd:src/ui/routes.tsx:143-155`).
   */
  const freshEpoch = () => data.reconnectEpoch();
  return {
    quota: createTopicRead<QuotaSnapshot>({
      tokens: data.tokens,
      epoch,
      freshEpoch,
      topics: ["quota"],
      fire,
      load: () => data.reads.read<QuotaSnapshot>("quota"),
    }),
    settings: createTopicRead<SettingsSnapshot>({
      tokens: data.tokens,
      epoch,
      freshEpoch,
      topics: ["settings"],
      fire,
      load: () => data.reads.read<SettingsSnapshot>("settings"),
    }),
  };
}
