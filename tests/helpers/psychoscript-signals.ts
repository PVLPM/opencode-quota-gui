/**
 * A stand-in for the host signals the Psychoscript data layer connects to.
 *
 * The host's `Signal` is an interface with `Connect`, `Once` and `Wait`; the
 * layer only connects, so the harness implements the same three members over a
 * listener set and lets a test fire them synchronously. No timer, no frame and
 * no frame clock is involved, so a test's ordering is the code's own.
 */

export interface HarnessConnection {
  readonly Connected: boolean;
  Disconnect(): void;
}

export interface SignalHarness<Args extends unknown[]> {
  readonly signal: {
    Connect(callback: (...args: Args) => void): HarnessConnection;
    Once(callback: (...args: Args) => void): HarnessConnection;
    Wait(): Promise<Args extends [] ? void : Args[number]>;
  };
  /** Fires every connected listener, in connection order. */
  emit(...args: Args): void;
  /** How many listeners are connected right now. */
  listeners(): number;
}

export function createSignalHarness<Args extends unknown[] = []>(): SignalHarness<Args> {
  const connected = new Set<(...args: Args) => void>();
  const waiting: Array<(...args: Args) => void> = [];

  const attach = (callback: (...args: Args) => void): HarnessConnection => {
    connected.add(callback);
    return {
      get Connected() {
        return connected.has(callback);
      },
      Disconnect() {
        connected.delete(callback);
      },
    };
  };

  return {
    signal: {
      Connect: attach,
      Once(callback) {
        const once = (...args: Args) => {
          connected.delete(once);
          callback(...args);
        };
        return attach(once);
      },
      Wait() {
        return new Promise((resolve) => {
          waiting.push((...args: Args) => {
            // SAFETY: a harness caller resolves with the signal's own arity.
            resolve((args.length <= 1 ? args[0] : args) as Args extends [] ? void : Args[number]);
          });
        });
      },
    },

    emit(...args) {
      for (const listener of [...connected]) listener(...args);
      for (const listener of waiting.splice(0)) listener(...args);
    },

    listeners: () => connected.size,
  };
}

/** One server event, in the shape the host hands to `OnEvent` listeners. */
export function serverEvent(type: string, data: unknown): ServerEvent {
  return { type, data, serverId: "local", directory: "/workspace" };
}
