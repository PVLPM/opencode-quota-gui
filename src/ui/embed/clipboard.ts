/**
 * The clipboard an embed page can actually use.
 *
 * A page inside `ui.embed` has no trusted origin, so the host refuses its
 * `navigator.clipboard` writes. The window half can copy with
 * `System.CopyText`, so the page's write becomes a `copy {text}` message over
 * the bridge (`../embed-bridge.ts`, `EmbedBridgeCopy`).
 *
 * `write` reports whether the message could be sent at all. When it could not
 * (the host's API is not installed yet) the promise rejects, so the caller's
 * copy-failed path runs instead of reporting a copy that never happened. There
 * is no queue and no retry: a write the host never received is simply lost.
 */
export function installEmbedClipboard(write: (text: string) => boolean): void {
  if (typeof navigator === "undefined") return;
  const clipboard = {
    writeText(text: string): Promise<void> {
      return write(text)
        ? Promise.resolve()
        : Promise.reject(new Error("The clipboard is not available in this page"));
    },
  };
  try {
    // The host exposes `clipboard` as a getter on `Navigator.prototype`; an own
    // property on the instance shadows it without touching the prototype.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      enumerable: true,
      value: clipboard,
    });
  } catch {
    // A host that froze the property keeps its own clipboard; nothing else moves.
  }
}
