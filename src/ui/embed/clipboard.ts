/**
 * The clipboard an embed page can actually use.
 *
 * A page inside `ui.embed` has no trusted origin, so the host refuses its
 * `navigator.clipboard` writes. The window half can copy with
 * `System.CopyText`, so the page's write becomes a `copy {text}` message over
 * the bridge (`../embed-bridge.ts`, `EmbedBridgeCopy`).
 */
export function installEmbedClipboard(write: (text: string) => void): void {
  if (typeof navigator === "undefined") return;
  const clipboard = {
    writeText(text: string): Promise<void> {
      write(text);
      return Promise.resolve();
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
