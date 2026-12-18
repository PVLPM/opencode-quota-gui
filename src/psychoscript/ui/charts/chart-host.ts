/**
 * The window's chart views, by the placement that draws them.
 *
 * A chart view is not free the way a node is: it holds the image of the figure it
 * last built (`./svg-chart-surface.ts:401-430`), and an image lives until
 * `Images.Release` (`opencode.d.ts:10700-10701`). So a card that leaves the
 * snapshot has to take its figure with it, and a panel that is going away has to
 * take all of them — otherwise the cache keeps decoding, holding and drawing
 * figures for cards nothing shows.
 *
 * This registry is the one place that answers that. A view is created the first
 * time a frame asks for its key and kept from then on, so a card that stays on
 * screen keeps its decoded figure across frames; `sweep` frees every key the last
 * frame did not ask for, which is how a range change, a tab switch or a window
 * narrowing gives back the images of the cards it removed; and `dispose` frees the
 * rest.
 *
 * The keys are the placements, never the payload: `usage:<accountId>:<windowId>`,
 * `analytics`, `models`, `session`, and whatever a later card is called, so the
 * same card asks for the same view in every frame and a different one cannot
 * accidentally inherit its image. A key is stable for as long as the placement is,
 * which is why a caller that renames a card (a new account in the same window)
 * gets a new image rather than a figure drawn for another account.
 *
 * The factory is the caller's, and it is the caller's because only it knows which
 * view a key draws and which inputs that view takes: the panel builds each one
 * from the window's `Images` cache and its `fire` (`../surface.ts`). This module
 * owns their lifetime and nothing else, so it has no host `require`, no service and
 * no rendering — a test drives it with a factory that counts.
 */

/** A view a frame can draw: something that holds a figure, and frees it. */
export interface ChartView {
  /** Frees whatever the view holds: its decoded image, above all. */
  dispose(): void;
}

export interface ChartHost<V extends ChartView> {
  /**
   * The view this key draws, built by the factory the first time it is asked for.
   *
   * Asking also marks the key as drawn, which is what `sweep` reads.
   */
  view(key: string): V;
  /**
   * Frees every view whose key no frame has asked for since the last sweep.
   *
   * Call it where a frame ends. Between two sweeps the marks accumulate, so a
   * frame that draws a key twice keeps it either way.
   */
  sweep(): void;
  /** Frees every view, drawn or not. Idempotent. */
  dispose(): void;
  /** The keys that hold a view right now, in creation order: for a test or a count. */
  live(): readonly string[];
}

export interface ChartHostOptions<V extends ChartView> {
  /**
   * Builds the view for a placement key.
   *
   * Called once per key. A factory that throws leaves the key unheld, so the next
   * frame asks again rather than drawing a half-built view.
   */
  create(key: string): V;
}

export function createChartHost<V extends ChartView>(options: ChartHostOptions<V>): ChartHost<V> {
  const held = new Map<string, V>();
  let drawn = new Set<string>();
  let closed = false;
  return {
    view(key) {
      if (closed) {
        // A frame after the panel's lifetime would hold an image nothing ever
        // releases, so it fails here instead of leaking one per frame.
        throw new Error(`The chart host was disposed and cannot build ${key}.`);
      }
      drawn.add(key);
      const existing = held.get(key);
      if (existing !== undefined) return existing;
      const created = options.create(key);
      held.set(key, created);
      return created;
    },

    sweep() {
      for (const [key, view] of [...held]) {
        if (drawn.has(key)) continue;
        held.delete(key);
        view.dispose();
      }
      drawn = new Set<string>();
    },

    dispose() {
      if (closed) return;
      closed = true;
      for (const view of [...held.values()]) view.dispose();
      held.clear();
      drawn = new Set<string>();
    },

    live: () => [...held.keys()],
  };
}
