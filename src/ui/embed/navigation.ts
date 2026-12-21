/**
 * The host's route messages, delivered to the app that applies them.
 *
 * The window half posts `navigate {path}` over the bridge
 * (`../embed-bridge.ts`), and the app applies it through its own
 * `parseLocation` and `navigate` (`../app.tsx`), exactly as a link would. But
 * the two are not ordered: the window sends a queued route as soon as the page
 * says `ready`, which is before the app has mounted, so a path can arrive with
 * no listener yet. It is kept, latest wins, and the app consumes it at setup.
 *
 * Module state is enough because one page holds one app; the browser dashboard
 * never imports the bridge that delivers here.
 */

let pending: string | undefined;
const listeners = new Set<(path: string) => void>();

/** One `navigate` message from the window half, before or after the app mounts. */
export function deliverNavigate(path: string): void {
  if (listeners.size === 0) {
    pending = path;
    return;
  }
  for (const listener of listeners) listener(path);
}

/** The last path that arrived before anyone listened, consumed once. */
export function takePendingNavigate(): string | undefined {
  const path = pending;
  pending = undefined;
  return path;
}

/** Listens for later routes; returns the unsubscribe. */
export function onNavigate(listener: (path: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
