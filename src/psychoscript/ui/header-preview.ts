/**
 * The combined quota preview's disclosure: one open/closed answer per strip.
 *
 * v1.4.0 kept this in a Solid controller per mounted strip
 * (`74e8fcfd:src/native/session-header-preview.ts:12-116`): hovering anywhere on
 * the strip opened one preview, a 120 ms delay let the pointer travel into it,
 * and re-entry cancelled the close. The host's own tooltip cannot do that here —
 * `ui.tooltip` opens on its trigger's hover and closes at once, with no way to
 * cancel, and a per-mark tooltip would open one surface per mark instead of one
 * for the strip (`api.md:797`, `api.md:2674-2684`). So the plugin owns `open`
 * (`api.md:2683`) while `disabled` suppresses the host's own hover opening
 * (`api.md:2684`), and this module is the state behind that prop.
 *
 * A render cannot hold state — `View` offers a memo, a handler wrapper and two
 * flags, and nothing that survives a frame (`opencode.d.ts:419-433`) — so the
 * disclosure lives beside the surface it belongs to, keyed by the strip that
 * owns it: two timelines draw two strips, and only the hovered one opens. The
 * one timer it schedules is cancelled by re-entry, by a press, by Escape and by
 * a strip that no longer has a card to list, so nothing waits in the background
 * and nothing polls a clock.
 */
import type { Surface } from "./surface.js";

/** How long the preview waits after the pointer leaves before it closes. */
export const PREVIEW_CLOSE_DELAY_MS = 120;

/**
 * The two places that keep the preview open.
 *
 * The strip is the trigger; the preview is its own floating surface, which the
 * pointer has to cross to reach the content. They are tracked apart so that
 * leaving the strip for the preview inside the delay keeps it open, and that
 * either one leaving schedules the close.
 */
export type PreviewPart = "strip" | "preview";

export interface PreviewDisclosure {
  /** What the frame draws: the host is told to keep the surface open. */
  open(): boolean;
  /** Part of the strip memo's version: it moves whenever this answer does. */
  version(): string;
  /** A pointer entered one part of the disclosure. */
  enter(part: PreviewPart): void;
  /** A pointer left one part of the disclosure. */
  leave(part: PreviewPart): void;
  /**
   * The strip was pressed.
   *
   * This is the keyboard path the contract cannot give the strip: 1.21 reports
   * no focus event — the `UiEventKind` table lists none (`api.md:1470-1490`) —
   * and `UiLayoutProps` offers `focusable` and `onHover` without an `onFocus`
   * (`api.md:2153-2158`), so a strip that takes focus still has no event to open
   * on and a press stands in for it.
   */
  press(): void;
  /** Closes now and asks for a redraw: Escape, and a mark that opens the panel. */
  close(): void;
  /**
   * Closes for a strip that has nothing to preview, without asking for a redraw:
   * the frame being built already draws the closed answer, so a redraw here
   * would be a frame drawing itself again.
   */
  reset(): void;
}

/** One disclosure per strip, for the life of the surface that draws it. */
const disclosures = new WeakMap<Surface, Map<string, PreviewDisclosure>>();

/**
 * Releases the disclosure of every strip this surface still files, except the
 * ones `live` names.
 *
 * The disclosure outlives a render because a render cannot hold state, and a
 * slot's render is a slot's whole lifecycle: `SlotSpec.render` has no unmount
 * (`opencode.d.ts:7905-7913`), so a strip the host stops drawing — a tab it
 * closes, a session the window no longer routes — is never told. Left alone its
 * entry keeps the close timer it armed and the parts it saw under the pointer,
 * and that timer asks for a redraw of a strip no frame draws any more. v1.4.0
 * released the same state from `onCleanup`
 * (`74e8fcfd:src/native/session-header.tsx:160`); here the frame that does draw
 * asks the host which strips are still on screen, and drops the rest.
 */
export function releasePreviewDisclosures(
  surface: Surface,
  live: (stripKey: string) => boolean,
): void {
  const byStrip = disclosures.get(surface);
  if (byStrip === undefined) return;
  for (const [stripKey, disclosure] of [...byStrip]) {
    if (live(stripKey)) continue;
    // `reset` is the release: it clears the timer and the parts without asking
    // for a redraw, because no frame will read this answer again.
    disclosure.reset();
    byStrip.delete(stripKey);
  }
}

/**
 * The disclosure of one strip.
 *
 * `stripKey` is the session the strip was drawn for: the host keeps several
 * timelines mounted, and the preview belongs to the one under the pointer.
 */
export function previewDisclosure(
  surface: Surface,
  stripKey: string,
  redraw: () => void,
): PreviewDisclosure {
  let byStrip = disclosures.get(surface);
  if (byStrip === undefined) {
    byStrip = new Map<string, PreviewDisclosure>();
    disclosures.set(surface, byStrip);
  }
  const existing = byStrip.get(stripKey);
  if (existing !== undefined) return existing;
  const created = createDisclosure(redraw);
  byStrip.set(stripKey, created);
  return created;
}

/** The state machine itself, without the surface it is filed under. */
export function createDisclosure(redraw: () => void): PreviewDisclosure {
  const inside = new Set<PreviewPart>();
  let open = false;
  let revision = 0;
  let closing: number | undefined;

  function cancelClose(): void {
    if (closing === undefined) return;
    clearTimeout(closing);
    closing = undefined;
  }

  function changed(): void {
    revision += 1;
    try {
      redraw();
    } catch {
      // A redraw the window has gone away from is not the disclosure's error,
      // and a throw here would be an unobserved rejection.
    }
  }

  function show(): void {
    cancelClose();
    if (open) return;
    open = true;
    changed();
  }

  function hide(): void {
    cancelClose();
    inside.clear();
    if (!open) return;
    open = false;
    changed();
  }

  function settle(): void {
    if (inside.size > 0) {
      show();
      return;
    }
    // One close per exit: a second leave event does not arm a second timer.
    if (!open || closing !== undefined) return;
    closing = setTimeout(() => {
      closing = undefined;
      if (inside.size > 0) return;
      open = false;
      changed();
    }, PREVIEW_CLOSE_DELAY_MS);
  }

  return {
    open: () => open,
    version: () => `${open ? "open" : "closed"}#${revision}`,

    enter(part) {
      inside.add(part);
      settle();
    },

    leave(part) {
      inside.delete(part);
      settle();
    },

    press() {
      inside.add("strip");
      show();
    },

    close() {
      hide();
    },

    reset() {
      cancelClose();
      inside.clear();
      if (!open) return;
      open = false;
    },
  };
}
