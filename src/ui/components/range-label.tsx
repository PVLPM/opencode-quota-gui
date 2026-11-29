import type { JSX } from "solid-js";

/**
 * A range button's label. While that range is still being prefetched it shows a
 * small spinning ring and marks itself busy; the ring is decorative and the
 * label text never changes.
 *
 * The ring's slot is always present, only its opacity follows the pending state:
 * mounting it on demand made the button (and every neighbour) shift by the ring
 * width each time a background read started or finished.
 */
export function RangeLabel(props: { label: string; pending: boolean }): JSX.Element {
  return (
    <span class="qg-range__label" aria-busy={props.pending ? "true" : undefined}>
      {props.label}
      <span
        class="qg-range__spinner"
        aria-hidden="true"
        data-pending={props.pending ? "true" : undefined}
      />
    </span>
  );
}
