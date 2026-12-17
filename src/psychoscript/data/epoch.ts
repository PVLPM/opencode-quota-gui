/**
 * Which server generation the window's answers belong to.
 *
 * A server switch is not a reconnection: every token is bumped, so every read
 * starts again, but a request that was already in flight for the old server
 * still answers. Nothing in an RPC answer says which server produced it, so a
 * read that was started before the switch and lands after it would be drawn as
 * the new server's — the old server's quota cards, providers and totals under a
 * header that now names another one. And when the new server rejects or is
 * unreachable, the old answer is all there is, so it would stay on screen with
 * nothing saying it is stale.
 *
 * So the switch bumps this counter and every read remembers the value it started
 * under. A read whose epoch moved draws nothing and its settle is dropped, which
 * leaves the tab in its loading or failed state — the truth about the server in
 * front of the user — instead of in the previous server's.
 *
 * Only a switch bumps it. A reconnection is the same server, so its last answer
 * is still that server's and stays drawable while the re-read runs; a retry and
 * a settings write are the same server too. There is no timer here: the counter
 * moves on the one edge that changes which server answers, and never on its own.
 */
export interface ServerEpoch {
  /** The generation a read started now belongs to. */
  current(): number;
  /** Starts a new generation: another server answers from here on. */
  bump(): void;
}

export function createServerEpoch(): ServerEpoch {
  let epoch = 0;
  return {
    current: () => epoch,
    bump() {
      epoch += 1;
    },
  };
}
