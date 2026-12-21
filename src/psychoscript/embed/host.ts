/**
 * The embedded dashboard's life in the window half.
 *
 * The panel draws the 1.4.0 dashboard inside a `ui.embed` node
 * (`opencode.d.ts:11310-11386`), which needs an embed id before it can draw
 * anything, and the id only exists after `Embeds.CreateAsync`
 * (`opencode.d.ts:13504-13505`) resolves. So this host owns that one
 * asynchronous step: the panel asks for `id()` on every frame, the first call
 * starts the creation, and the resolution asks the window for one more frame —
 * the node is drawn by the frame that has an id.
 *
 * The page it creates is a complete document (`./document.ts`): the built
 * dashboard with its script and stylesheet inlined, so the embed loads with no
 * network, no origin and no dashboard server — which is what makes it work on a
 * remote OpenCode server too, where the loopback dashboard does not exist on
 * this machine. Everything it reads comes back through `./relay.ts`.
 *
 * The host declines in one case only: `Embeds.Available()` false, which is the
 * contract's own "this build or platform has no web embed engine"
 * (`opencode.d.ts:13502-13503`). The panel then draws its native body, so a
 * host without embeds is slower to look at, never blank.
 */
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeConnection,
  type EmbedBridgeEvent,
  type EmbedBridgeMessage,
} from "../../contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../data/rpc.js";
import { createEmbedRelay, type EmbedRelay } from "./relay.js";

/**
 * The library variables the dashboard's own stylesheet reads, and the host
 * token each one means.
 *
 * `src/ui/styles.css` draws its palette with these names (line 28-36, 222, 649,
 * 1278, 1508, 2142, 2883, 3095): they are `@opencode/ui` variables that the
 * Desktop window defines on its own root, which a panel in the host's document
 * inherits for free. An isolated embed inherits nothing, so only the library's
 * fallback values are in scope there — and those follow the OS scheme rather
 * than the app's. Resolving the same meanings from `Theme.Resolve`
 * (`api.md` v2.6.4:361-373, 894-956) puts the host's own colours back on the
 * page in both schemes.
 *
 * The list is the dashboard's own nine surfaces plus the four status inks it
 * paints with; it is not a general theme bridge. Library components the page
 * mounts (the segmented range control, switches, inputs) keep their fallback
 * tokens, which is the one visible difference from the in-panel 1.4.0 look.
 */
const THEME_TOKENS: readonly Readonly<{ variable: string; token: SemanticToken }>[] = [
  { variable: "--text-interactive-base", token: "text-interactive" },
  { variable: "--border-interactive-active", token: "accent" },
  { variable: "--border-weak-base", token: "border-weak" },
  { variable: "--border-weaker-base", token: "border-weak" },
  { variable: "--border-weak-selected", token: "border-focus" },
  { variable: "--border-warning-base", token: "status-warning" },
  { variable: "--surface-base-hover", token: "surface-hover" },
  { variable: "--surface-raised-base-hover", token: "surface-hover" },
  { variable: "--surface-critical-weak", token: "status-danger-bg" },
  { variable: "--surface-warning-weak", token: "status-warning-bg" },
  { variable: "--icon-critical-base", token: "status-danger" },
  { variable: "--icon-warning-base", token: "status-warning" },
  { variable: "--icon-success-base", token: "status-success" },
];

export type EmbedHostState = "idle" | "starting" | "ready" | "unavailable";

export interface EmbedHostOptions {
  readonly embeds: EmbedsService;
  /** The host call the relay makes: the window's own dashboard RPC. */
  readonly request: DashboardRpcRequest;
  /** The whole page: the built dashboard with its assets inlined. */
  readonly document: string;
  /** Absent on a host that does not expose the theme; then no CSS is injected. */
  readonly theme: ThemeService | undefined;
  /**
   * The window's event connection as the host last reported it, or nothing
   * before the first value: the page draws the same three states its own stream
   * would (`src/ui/dashboard-client.ts:102`), so the first thing it is told is
   * where the connection already stands.
   */
  readonly connectedNow: () => boolean | undefined;
  readonly warn: (message: string) => void;
  /** Asks the window for one frame, so a resolved id reaches the panel. */
  readonly fire: () => void;
}

export interface EmbedHost {
  /** What the panel may draw right now. */
  state(): EmbedHostState;
  /** The embed's id, asking the host to create it on the first call. */
  id(): string | undefined;
  /** One invalidation, as the window's event pump received it. */
  event(event: unknown): void;
  /** The window's event connection went up or down. */
  connected(connected: boolean): void;
  dispose(): void;
}

/**
 * The stylesheet the host injects: the resolved meaning of every mapped token,
 * plus the scheme the library's own tokens follow.
 *
 * `@opencode/ui` picks its palette with `@media (prefers-color-scheme: dark)`
 * and sets `color-scheme` per scheme (`node_modules/@opencode/ui/src/styles/theme.css:
 * 91, 361-365`). Inside the embed that media query follows the operating
 * system, not the app, so the library's controls read light on a light OS even
 * when OpenCode is dark. Declaring `color-scheme` on the page's root sets the
 * used scheme, and the used scheme is what `prefers-color-scheme` reports, so
 * the library follows the host's own answer instead —
 * `Theme.IsDark()` (`opencode.d.ts:12632-12650`, `api.md` v2.6.4:894-956).
 */
function themeSheet(theme: ThemeService | undefined): string | undefined {
  if (theme === undefined) return undefined;
  const declarations = THEME_TOKENS.map(
    ({ variable, token }) => `  ${variable}: ${theme.Resolve(token)};`,
  );
  const font = theme.Font("sans");
  if (font.length > 0) declarations.push(`  --font-family-sans: ${font};`);
  let dark: boolean | undefined;
  try {
    dark = theme.IsDark();
  } catch {
    // A host that cannot answer keeps the library's own scheme selection.
    dark = undefined;
  }
  if (dark !== undefined) declarations.unshift(`  color-scheme: ${dark ? "dark" : "light"};`);
  return `:root {\n${declarations.join("\n")}\n}\n`;
}

export function createEmbedHost(options: EmbedHostOptions): EmbedHost {
  const relay: EmbedRelay = createEmbedRelay({
    request: options.request,
    post: (message) => post(message),
  });
  let state: EmbedHostState = "idle";
  let embedId: string | undefined;
  let cssKey: string | undefined;
  let messages: Connection | undefined;
  let themeChanged: Connection | undefined;
  let disposed = false;

  function post(message: EmbedBridgeMessage): boolean {
    if (embedId === undefined || disposed) return false;
    try {
      // `false` is the host refusing this payload: over the 1 MiB cap, or an
      // embed that closed between the write and this message
      // (`embeds/service.rs:120-141` at v2.6.4).
      return options.embeds.PostMessage(embedId, message) === true;
    } catch {
      // A closed embed swallows its messages; the page is gone with it.
      return false;
    }
  }

  /** The state the page would have drawn from its own stream, and now cannot miss. */
  function sendConnection(): void {
    const connected = options.connectedNow();
    if (connected === undefined) return;
    post({
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "connection",
      connected,
    });
  }

  /** The page's handshake: its listener is attached, so the state can be sent. */
  function isReady(payload: unknown): boolean {
    if (typeof payload !== "object" || payload === null) return false;
    const candidate = payload as { protocol?: unknown; kind?: unknown };
    return candidate.protocol === EMBED_BRIDGE_PROTOCOL && candidate.kind === "ready";
  }

  /** Re-injects the sheet after a theme change, replacing the one before it. */
  function applyTheme(): void {
    if (embedId === undefined) return;
    const sheet = themeSheet(options.theme);
    if (cssKey !== undefined) {
      try {
        options.embeds.RemoveCss(embedId, cssKey);
      } catch {
        // The embed went away between the change and this write.
      }
      cssKey = undefined;
    }
    if (sheet === undefined) return;
    try {
      cssKey = options.embeds.InsertCss(embedId, sheet) ?? undefined;
    } catch {
      // A host that cannot inject CSS keeps the unthemed page; nothing else moves.
    }
  }

  function ready(id: string): void {
    if (disposed) {
      // The window closed while the host was still building the surface.
      try {
        options.embeds.Close(id);
      } catch {
        // Nothing to release.
      }
      return;
    }
    embedId = id;
    state = "ready";
    try {
      messages = options.embeds.Message.Connect((from, payload) => {
        if (from !== embedId) return;
        // The page says it is listening; that is the one moment this half can
        // tell it anything the page would otherwise have missed.
        if (isReady(payload)) {
          sendConnection();
          return;
        }
        relay.receive(payload);
      });
    } catch {
      // A host that refuses the signal still renders the page; it just hears nothing.
    }
    if (options.theme !== undefined) {
      try {
        themeChanged = options.theme.Changed.Connect(() => applyTheme());
      } catch {
        // A theme that cannot be followed keeps the colours it started with.
      }
      // The initial sheet is applied here rather than passed as
      // `CreateAsync({ css })`: the host tracks that one as `css-0`
      // (`embeds/create.rs:163-173` at v2.6.4) and hands out no key for it, so
      // the first `InsertCss` on a theme change would stack a second sheet
      // instead of replacing the first. Inserting once the id exists keeps the
      // key with this half, which is what makes every later change a replace.
      applyTheme();
    }
    options.fire();
  }

  function start(): void {
    if (state !== "idle" || disposed) return;
    state = "starting";
    let available = false;
    try {
      available = options.embeds.Available();
    } catch {
      available = false;
    }
    if (!available) {
      state = "unavailable";
      options.fire();
      return;
    }
    let created: Promise<string>;
    try {
      created = options.embeds.CreateAsync({
        html: options.document,
        title: "Quota & Usage",
        // The app's own base surface, so the first painted frame is not white.
        backgroundColor: "bg-base",
      });
    } catch (error) {
      state = "unavailable";
      options.warn(`The embedded dashboard could not be created: ${describe(error)}`);
      options.fire();
      return;
    }
    created.then(ready, (error: unknown) => {
      // The window may have gone while the host was still building the surface;
      // there is then no panel to fall back and no warning worth writing.
      if (disposed) return;
      // The one documented refusal is a policy or engine failure; the panel
      // falls back to its native body rather than drawing an empty frame.
      state = "unavailable";
      options.warn(`The embedded dashboard could not be created: ${describe(error)}`);
      options.fire();
    });
  }

  return {
    state: () => state,

    id() {
      if (state === "idle") start();
      return state === "ready" ? embedId : undefined;
    },

    event(event: unknown): void {
      const message: EmbedBridgeEvent = {
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "event",
        event,
      };
      post(message);
    },

    connected(connectedNow: boolean): void {
      const message: EmbedBridgeConnection = {
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "connection",
        connected: connectedNow,
      };
      post(message);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const connection of [messages, themeChanged]) {
        try {
          connection?.Disconnect();
        } catch {
          // A signal the host already withdrew.
        }
      }
      messages = undefined;
      themeChanged = undefined;
      if (embedId !== undefined) {
        try {
          options.embeds.Close(embedId);
        } catch {
          // The host closed it with the window.
        }
      }
      embedId = undefined;
      state = "idle";
    },
  };
}

/** A thrown value's own sentence, for the one warning the window writes. */
function describe(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "the host refused the embed";
}
