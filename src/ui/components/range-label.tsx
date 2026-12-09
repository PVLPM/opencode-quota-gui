import type { JSX } from "solid-js";

/**
 * A range button's label. While that range is still being prefetched it shows a
 * small spinning ring and marks itself busy; the ring is decorative and the
 * label text never changes.
 *
 * The ring's slot is always present, only its opacity follows the pending state:
 * mounting it on demand made the button (and every neighbour) shift by the ring
 * width each time a background read started or finished.
 *
 * The slot is mirrored on the leading side, because a single trailing slot is
 * not furniture but an imbalance: the segment's content box was `text + gap +
 * slot` wide, so every label sat half a slot left of the segment that carries
 * it, and the selected pill — the segment's own box — read as shifted off its
 * label. The twin is empty and paints nothing; the segment's padding gives back
 * exactly what it takes (`styles.css`), so the control keeps the width one slot
 * per label ever needed.
 */
export function RangeLabel(props: { label: string; pending: boolean }): JSX.Element {
  return (
    <span class="qg-range__label" aria-busy={props.pending ? "true" : undefined}>
      <span class="qg-range__slot" aria-hidden="true" />
      {props.label}
      <span
        class="qg-range__spinner"
        aria-hidden="true"
        data-pending={props.pending ? "true" : undefined}
      />
    </span>
  );
}
