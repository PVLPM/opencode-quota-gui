import type { JSX } from "solid-js";
import { createSignal, Show } from "solid-js";

/**
 * Foreground loading state (Session B §21).
 *
 * Fast loads must not flash anything, so a foreground wait becomes visible only
 * after a full second. The compact fixed panel is hidden the instant the request
 * settles — success, handled failure, or a supersede that changes what is on
 * screen. It carries no spinner: only the border fades while work continues.
 */
export interface BusyState {
  /** A foreground request whose requested scope is not on screen yet. */
  active: boolean;
  /** Usable content is already visible (copy becomes "Updating …"). */
  hasData: boolean;
}

export interface BusyIndicator {
  visible: () => boolean;
  hasData: () => boolean;
  /** Whole seconds since the foreground request started. */
  elapsedSeconds: () => number;
  update: (state: BusyState) => void;
  dispose: () => void;
}

export const BUSY_DELAY_MS = 1000;

export function createBusyIndicator(delayMs: number = BUSY_DELAY_MS): BusyIndicator {
  const [visible, setVisible] = createSignal(false);
  const [hasData, setHasData] = createSignal(false);
  const [elapsedSeconds, setElapsedSeconds] = createSignal(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };

  return {
    visible,
    hasData,
    elapsedSeconds,
    update(state) {
      setHasData(state.hasData);
      if (!state.active) {
        clear();
        setVisible(false);
        return;
      }
      if (visible() || timer !== undefined) return;
      // Real wall-clock time since the request started; nothing is estimated.
      const startedAt = Date.now();
      setElapsedSeconds(0);
      ticker = setInterval(
        () => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)),
        1000,
      );
      timer = setTimeout(() => {
        timer = undefined;
        setVisible(true);
      }, delayMs);
    },
    dispose() {
      clear();
      setVisible(false);
    },
  };
}

export function BusyOverlay(props: { indicator: BusyIndicator; label: string }): JSX.Element {
  // The ticking counter is hidden from assistive tech so the live region announces only the verb.
  const verb = (): string =>
    `${props.indicator.hasData() ? "Updating" : "Loading"} ${props.label}…`;
  return (
    <Show when={props.indicator.visible()}>
      <output class="qg-busy" aria-live="polite">
        {verb()}
        <span aria-hidden="true"> {props.indicator.elapsedSeconds()} s</span>
      </output>
    </Show>
  );
}

/**
 * The small inline spinner a value shows while it is being refreshed.
 *
 * It sits beside the number it replaces, so a revalidation never blanks a value
 * the viewer already read: the last known number stays on screen and this says
 * it is being updated. The label is the accessible name; a screen reader hears
 * "Updating recorded tokens" once, and the glyph itself carries no text.
 */
export function InlineBusy(props: { label: string; class?: string }): JSX.Element {
  return (
    <output
      class={props.class === undefined ? "qg-inline-busy" : `qg-inline-busy ${props.class}`}
      aria-label={props.label}
      title={props.label}
    >
      <span class="qg-inline-busy__glyph" aria-hidden="true" />
    </output>
  );
}
