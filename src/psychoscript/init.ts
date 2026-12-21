/**
 * The Psychoscript window entry.
 *
 * The host loads this folder directly: `plugin.toml` names it, and the schema's
 * default `entry` — `init.js`, the file the build writes — is what the host runs
 * in its own VM. One setup runs per window, so the data layer is created once,
 * held for the window's whole life, and disposed with it: the panel, the strip
 * and the settings page are views onto that one layer, and the quota alerts it
 * raises keep arriving while all three are closed.
 *
 * The redraw signal comes first, before either half that draws: the data layer
 * owns when a frame is owed — a server event invalidated a read, or a re-read
 * moved every token — and the surface owns how it is asked for, since the same
 * redraw re-calls the contributions the host re-calls only on request. So the
 * layer takes a callback, the setup hands it the surface's `fire` once the
 * surface exists, and until then the signal itself is asked: a frame is a
 * redraw, and a memo the tokens did not move costs no script call.
 *
 * The panel's body is the 1.4.0 dashboard in an embed (`./embed/host.js`). The
 * page is a whole document the window hands to `Embeds.CreateAsync`, and it reads
 * back through `./embed/relay.js`; a host without an embed engine, or one that
 * refuses the surface, keeps the native panel the rest of this folder draws.
 */
import { createGuiData } from "./data/index.js";
import { EMBED_DOCUMENT } from "./embed/document.js";
import { createEmbedHost, type EmbedHost } from "./embed/host.js";
import { registerContributions } from "./ui/contributions.js";
import { createSurface, type Surface } from "./ui/surface.js";

const plugin: PluginLibrary = require("@opencode/plugin");

/**
 * A host service the window can do without.
 *
 * The window half's services are looked up one by one, and a host older than one
 * of them answers with an error instead of a service — the same reading the data
 * layer takes of `Sessions` (`./data/index.ts:151-157`). A lookup that fails here
 * leaves the caller with nothing, never with a stand-in.
 */
function absent<T>(lookup: () => T): T | undefined {
  try {
    return lookup();
  } catch {
    return undefined;
  }
}

module.exports = plugin.defineWindow((ctx: WindowContext) => {
  const signal = ctx.CreateSignal();
  // Late-bound on purpose: the surface renders from the data layer, so it is
  // created after it, and the layer must not hold a surface that does not exist
  // yet. A data-layer invalidation reaches this the first time an event or a
  // re-read asks for a frame, which is a later turn than the setup.
  let surface: Surface | undefined;
  const data = createGuiData(ctx, {
    redraw: () => (surface === undefined ? signal.Fire() : surface.fire()),
  });

  // Dates come from the payload's own zone offsets; this is the window's own
  // offset, kept for a server that predates the field. `Console.Warn` is where
  // that substitution is reported, once per window.
  const system = ctx.GetService("System");
  const log = ctx.GetService("Console");

  // The embedded dashboard, built from the two services it needs: the host's
  // embed engine and the window's own RPC. It is not created here — `id()` starts
  // it on the first panel frame that asks, so a window whose panel never opens
  // never builds a web surface.
  const embeds = absent(() => ctx.GetService("Embeds"));
  const embed: EmbedHost | undefined =
    embeds === undefined
      ? undefined
      : createEmbedHost({
          embeds,
          request: (rpcId, method, input, options) =>
            ctx.GetService("Server").RpcAsync(rpcId, method, input, options),
          document: EMBED_DOCUMENT,
          theme: absent(() => ctx.GetService("Theme")),
          connectedNow: () => data.connected(),
          warn: (message) => {
            log.Warn(message);
          },
          // Late-bound for the same reason the data layer's redraw is: the host
          // is created before the surface it asks for frames from.
          fire: () => surface?.fire(),
        });

  surface = createSurface({
    data,
    layout: ctx.GetService("Layout"),
    tabs: ctx.GetService("Tabs"),
    // The data layer already asked the host for its sessions and kept the answer,
    // absent or not: asking again here is how one of the two would end up with a
    // service the other was told does not exist.
    sessions: data.sessions,
    // The charts' two services, asked for the same way and absent for the same
    // reason: a host that exposes one and not the other draws no chart, and
    // nothing here invents a palette or an image for it (`ChartWorkspace`,
    // `./ui/surface.ts`).
    theme: absent(() => ctx.GetService("Theme")),
    images: absent(() => ctx.GetService("Images")),
    windowOffset: (ms) => system.UtcOffset(ms),
    warn: (message) => {
      log.Warn(message);
    },
    signal,
    embed,
  });

  // The page is not drawn by the window's tokens: it reads through the bridge, so
  // the two things it cannot ask for — that something changed, and that the event
  // connection moved — are forwarded to it as they happen.
  if (embed !== undefined) {
    data.onInvalidated((event) => {
      embed.event(event);
    });
    data.onConnected((connected) => {
      embed.connected(connected);
    });
  }

  // The cache observer is the layer's own runtime, so the contributions take it
  // as an argument: no host service answers the same question, and the pill
  // that draws it must read the one runtime the events were delivered to.
  registerContributions(ctx, surface, data.cacheObserver.runtime);

  // The window's half is going away; the event stream, the held viewers and the
  // notification policy stop with it rather than outliving the interface.
  ctx.Disposing.Connect(() => {
    embed?.dispose();
    data.dispose();
    surface?.dispose();
  });
});
