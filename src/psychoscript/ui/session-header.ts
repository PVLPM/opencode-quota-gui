/**
 * The session header's quota strip: 1.4.0's round tokens and combined preview.
 *
 * It sits at `session.header`, after the title and before the host's own usage
 * figures, and it is the compact face of the same cards the panel draws: one
 * 28 px circle per provider, up to three concentric rings on that provider's
 * server-packed tracks, its mark in the middle, and a dot when a pricing Peak
 * is now or within the hour. Pressing a token reveals the dashboard panel for
 * this session. Hovering the tokens opens the combined preview, which is their
 * one tooltip: every card the quota answer lists, with its mark, name, plan,
 * account, peak text and every percentage row it reports.
 *
 * This is v1.4.0's `session.header` Slot in the host's own nodes
 * (`74e8fcfd:src/native/session-header.tsx`,
 * `74e8fcfd:src/native/session-header-strip.tsx`,
 * `74e8fcfd:src/native/session-header.css`). The rings are one `ui.canvas`
 * because the host has no per-arc progress node, and the preview is one
 * `ui.tooltip` whose open state the plugin owns, so the pointer can cross from
 * a token into the content before it closes.
 *
 * The strip draws nothing rather than a placeholder while the first read is in
 * flight or after a failed one, and it reports a missing answer as one muted
 * alert mark, never as a blank space where quota used to be.
 */
import type { SettingsSnapshot } from "../../contracts/dashboard.js";
import type { DisplayPreferences } from "../../ui/quota-semantics.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import {
  NOTE,
  OVERFLOW,
  OVERFLOW_TEXT,
  PREVIEW,
  PREVIEW_CARD,
  PREVIEW_FILL,
  PREVIEW_HEAD,
  PREVIEW_LABEL,
  PREVIEW_META,
  PREVIEW_META_TEXT,
  PREVIEW_PEAK,
  PREVIEW_PROVIDER,
  PREVIEW_RESET,
  PREVIEW_ROW,
  PREVIEW_TRACK,
  PREVIEW_VALUE,
  previewValueColor,
  STRIP,
  severityColor,
  TITLE,
  TOKEN,
} from "./design.js";
import {
  type PreviewDisclosure,
  type PreviewPart,
  previewDisclosure,
  releasePreviewDisclosures,
} from "./header-preview.js";
import {
  type HeaderPeak,
  headerTokens,
  type PreviewCardView,
  type PreviewRowView,
  previewCards,
  type TokenView,
} from "./model.js";
import { clampRingPercent } from "./percent.js";
import { providerMark } from "./provider-mark.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/* The token ----------------------------------------------------------------- */

/** The token's box, and the canvas that fills it: 1.4.0's 28 px circle. */
const TOKEN_SIZE = 28;
/** The ring centre of that box. */
const RING_CENTRE = TOKEN_SIZE / 2;
/** Ring tracks by slot, outer to inner (`74e8fcfd:src/native/session-header-strip.tsx:97`). */
const RING_RADII = [12, 9.5, 7] as const;
const RING_WIDTH = 2;
/** 1.4.0's track: `#494949` at 0.6 opacity (`session-header.css:69-73`). */
const TRACK_INK = "#49494999";
/** The peak dot's 1 px halo, the product background it sits on. */
const PEAK_HALO_INK = "#0a0a0a";
const PEAK_NOW_INK = "#f17471";
const PEAK_SOON_INK = "#f4cf74";
/** The mark's own opacity in 1.4.0 (`session-header.css:90-94`). */
const LOGO_OPACITY = 0.9;

/** The marks row: 4 apart, the strip's own rhythm. */
const MARKS: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
});

/** The marks row's key, so a press can tell its own from a token's. */
const MARKS_KEY = "quota-marks";

/** How many tokens a compact header keeps before its `+N`: a proposal for the owner. */
const COMPACT_TOKEN_COUNT = 3;

/** The failure mark keeps the strip's height without claiming a percentage. */
const FAILED: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  pad: 2,
  radius: 6,
  cursor: "pointer",
  hover: "surface-hover",
});

/** The tooltip's own column, for the one-line surfaces that keep their own. */
const TOOLTIP: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, maxW: 260 });

function preferencesOf(settings: SettingsSnapshot | undefined): DisplayPreferences {
  return displayPreferencesFromValues(settings?.values ?? {});
}

/**
 * One ring's sweep, in radians, from the top going clockwise: v1.4.0's
 * `stroke-dasharray` on a `pathLength="100"` circle, turned into an arc.
 */
export function ringSweep(percent: number): number {
  return (Math.PI * 2 * clampRingPercent(percent)) / 100;
}

/** The start of every ring: 12 o'clock, as 1.4.0's `rotate(-90 14 14)`. */
const RING_START = -Math.PI / 2;

/**
 * One token's canvas shapes: a track per ring, then each ring's own arc.
 *
 * The radius is the server's packed `slot`, never the ring's position in the
 * array, so a hidden middle window leaves its track empty instead of moving
 * the inner ring outward. The arc's colour is that ring's severity band.
 */
export function ringShapes(rings: TokenView["rings"]): CanvasOp[] {
  const shapes: CanvasOp[] = [];
  for (const ring of rings) {
    shapes.push({
      kind: "circle",
      center: [RING_CENTRE, RING_CENTRE],
      radius: RING_RADII[ring.slot],
      stroke: TRACK_INK,
      strokeWidth: RING_WIDTH,
    });
  }
  for (const ring of rings) {
    shapes.push({
      kind: "arc",
      center: [RING_CENTRE, RING_CENTRE],
      radius: RING_RADII[ring.slot],
      startAngle: RING_START,
      endAngle: RING_START + ringSweep(ring.percent),
      stroke: severityColor(ring.severity),
      strokeWidth: RING_WIDTH,
      cap: "butt",
    });
  }
  return shapes;
}

/** The mark at the token's centre: 10 px inside rings, 13 px without. */
function tokenMark(token: TokenView): UiNode {
  const size = token.rings.length > 0 ? 10 : 13;
  return ui.box({ key: `${token.key}-mark`, opacity: LOGO_OPACITY }, [
    providerMark(token.logoKey, size),
  ]);
}

/** The peak dot: 6 px at the top-right, over a 1 px halo of the product's background. */
function peakDot(token: TokenView): UiNode | null {
  if (token.peak === undefined) return null;
  const ink = token.peak === "now" ? PEAK_NOW_INK : PEAK_SOON_INK;
  return ui.box(
    {
      key: `${token.key}-peak`,
      pin: { top: -3, right: -3 },
      w: 8,
      h: 8,
      radius: 4,
      center: true,
      fill: PEAK_HALO_INK,
    },
    [ui.box({ w: 6, h: 6, radius: 3, fill: ink })],
  );
}

function tokenNode(
  surface: Surface,
  view: View,
  token: TokenView,
  sessionId: string | undefined,
  disclosure: PreviewDisclosure,
): UiNode {
  return ui.row(
    TOKEN,
    {
      key: token.key,
      role: "button",
      label: token.ariaLabel,
      // Focus is opt-in, and this token is a control: it is what the keyboard
      // reaches inside the frame's focus group, and the host presses it on
      // Space exactly as the pointer does (`opencode.d.ts:928-930`,
      // `:1308-1311`). v1.4.0's stops were its mark buttons for the same reason
      // (`74e8fcfd:src/native/session-header-strip.tsx:70-92`).
      focusable: true,
      onPress: view.Handler(() => {
        // The panel takes over from the preview: v1.4.0 closed the disclosure on
        // the way to `onOpenPanel` (`74e8fcfd:src/native/session-header.tsx:286-289`).
        // The reveal moves no route — 1.4.0's slot handler opened the panel and
        // left its internal route alone (`74e8fcfd:src/native/gui.tsx:200`).
        disclosure.close();
        surface.revealPanel(sessionId);
      }),
    },
    [
      ui.canvas(
        {
          key: `${token.key}-rings`,
          w: TOKEN_SIZE,
          h: TOKEN_SIZE,
          viewBox: [TOKEN_SIZE, TOKEN_SIZE],
          center: true,
          shapes: ringShapes(token.rings),
        },
        [tokenMark(token)],
      ),
      peakDot(token),
    ],
  );
}

/**
 * The `+N` chip a compact header ends with: how many tokens the row leaves
 * out, and the same panel action a token has.
 */
function overflowNode(
  surface: Surface,
  view: View,
  hiddenCount: number,
  sessionId: string | undefined,
  disclosure: PreviewDisclosure,
): UiNode {
  return ui.box(
    OVERFLOW,
    {
      key: "quota-overflow",
      role: "button",
      label: `Show ${hiddenCount} more quota ${
        hiddenCount === 1 ? "card" : "cards"
      } in the dashboard`,
      focusable: true,
      onPress: view.Handler(() => {
        disclosure.close();
        surface.revealPanel(sessionId);
      }),
    },
    [ui.text(`+${hiddenCount}`, OVERFLOW_TEXT)],
  );
}

/* The preview --------------------------------------------------------------- */

/**
 * One hover report, as the part of the disclosure it belongs to.
 *
 * `event.entered` says which half of the trip this is (`api.md:1973-1974`); anything
 * else counts as the pointer leaving, so a host that drops the flag closes the
 * preview rather than pinning it open.
 */
function hoverHandler(view: View, part: PreviewPart, disclosure: PreviewDisclosure): UiHandler {
  return view.Handler((event: UiEvent) => {
    if (event.entered === true) disclosure.enter(part);
    else disclosure.leave(part);
  });
}

/** The ink of a peak text: red inside a Peak, amber when one is near. */
function peakInk(peak: HeaderPeak | undefined): Color | undefined {
  if (peak === "now") return PEAK_NOW_INK;
  if (peak === "soon") return PEAK_SOON_INK;
  return undefined;
}

/**
 * One row of the preview: its label, figure and reset, then its bar.
 *
 * v1.4.0's row drew the same four things in one list item
 * (`74e8fcfd:src/native/session-header.tsx:99-121`): the meta line, the reset
 * pushed to the far end, and the bar under it. Nothing here takes a press: the
 * preview is display only.
 */
function previewRowNode(row: PreviewRowView): UiNode {
  const meta: (UiNode | null)[] = [
    ui.text(row.label, PREVIEW_LABEL, { key: `label-${row.rowId}` }),
    ui.text(row.valueText, PREVIEW_VALUE, {
      key: `value-${row.rowId}`,
      color: previewValueColor(row.severity),
    }),
  ];
  if (row.countdown !== undefined) {
    meta.push(ui.spacer({ key: `gap-${row.rowId}` }));
    meta.push(ui.text(`Resets in ${row.countdown}`, PREVIEW_RESET, { key: `reset-${row.rowId}` }));
  }
  return ui.col(PREVIEW_ROW, { key: `row-${row.rowId}` }, [
    ui.row(PREVIEW_META, meta),
    // The track is the remaining half and the fill the row's own share of it, so
    // one box reads as the two-part bar v1.4.0 painted.
    ui.box(PREVIEW_TRACK, { key: `bar-${row.rowId}` }, [
      ui.box({
        ...PREVIEW_FILL,
        w: `${clampRingPercent(row.percent)}%`,
        fill: severityColor(row.severity),
      }),
    ]),
  ]);
}

/** One card of the preview: its head, then every row it stands for. */
function previewCardNode(card: PreviewCardView): UiNode {
  const head: (UiNode | null)[] = [
    ui.box({ key: `mark-${card.key}`, opacity: LOGO_OPACITY }, [providerMark(card.logoKey, 13)]),
    ui.text(card.providerLabel, PREVIEW_PROVIDER, { key: `name-${card.key}` }),
  ];
  if (card.planLabel !== undefined) {
    head.push(ui.text(card.planLabel, PREVIEW_META_TEXT, { key: `plan-${card.key}` }));
  }
  if (card.accountLabel !== undefined) {
    head.push(ui.text(card.accountLabel, PREVIEW_META_TEXT, { key: `account-${card.key}` }));
  }
  const ink = peakInk(card.peak);
  if (card.peakText !== undefined) {
    head.push(ui.spacer({ key: `space-${card.key}` }));
    head.push(
      ui.text(card.peakText, PREVIEW_PEAK, {
        key: `peak-${card.key}`,
        ...(ink === undefined ? {} : { color: ink }),
      }),
    );
  }
  return ui.col(PREVIEW_CARD, { key: `card-${card.key}` }, [
    ui.row(PREVIEW_HEAD, head),
    ...card.rows.map((row) => previewRowNode(row)),
  ]);
}

/**
 * The whole preview: every eligible card, in the strip's own order.
 *
 * Its own hover is reported so the pointer can leave the tokens for the content
 * and back without the surface flickering; a host that never reports hover
 * inside the tooltip body simply closes after the delay instead.
 */
function previewBody(
  cards: readonly PreviewCardView[],
  view: View,
  disclosure: PreviewDisclosure,
): UiNode {
  const children: (UiNode | null)[] = [];
  cards.forEach((card, index) => {
    // v1.4.0 separated two cards with a hairline
    // (`74e8fcfd:src/native/session-header.css:181-185`).
    if (index > 0) children.push(ui.divider({ key: `divider-${card.key}`, color: "#303030" }));
    children.push(previewCardNode(card));
  });
  return ui.col(
    PREVIEW,
    {
      key: "quota-preview",
      onHover: hoverHandler(view, "preview", disclosure),
    },
    children,
  );
}

/**
 * One failed read, as the strip's one alert mark.
 *
 * The mark stands for this session's quota, so the panel opens in this
 * session's region: left to the routed session, a strip drawn on a non-routed
 * tab would open someone else's. The route the panel stands on is kept, as
 * 1.4.0's mark revealed without navigating (`74e8fcfd:src/native/gui.tsx:200`).
 */
function failureNode(
  surface: Surface,
  view: View,
  message: string,
  sessionId: string | undefined,
): UiNode {
  return ui.tooltip({ key: "tip-quota-failed", side: "bottom" }, [
    ui.row(
      FAILED,
      {
        key: "quota-failed",
        role: "button",
        label: `Quota unavailable: ${message}`,
        onPress: view.Handler(() => {
          surface.revealPanel(sessionId);
        }),
      },
      [ui.icon("circle-exclamation", { size: 14, color: "icon-base" }, { tone: "warning" })],
    ),
    ui.col(TOOLTIP, [ui.text("Quota unavailable", TITLE), ui.text(message, NOTE)]),
  ]);
}

/* The Slot ------------------------------------------------------------------ */

/**
 * Which strips the host is still drawing, asked of the host itself.
 *
 * A window draws the header of the session it routes and of every tab it keeps
 * mounted, which is what `Sessions.Routed()` and `Sessions.Open()` answer
 * (`opencode.d.ts:9822-9825`). A window that exposes no sessions service —
 * `surface.sessions` is optional — says nothing, and then no strip is released on
 * a guess. `current` is live by definition: it is the strip this frame is drawing.
 *
 * The assumption is that every header the host draws belongs to a session it
 * routes or keeps open, because those two lists are the only ones the surface
 * publishes. Its consequence is one-sided: a strip drawn for a session neither
 * list names is judged gone, and the preview it opened is released on the next
 * frame. That costs such a strip its own disclosure and never another's.
 */
function drawnStrips(
  surface: Surface,
  current: string,
): ((stripKey: string) => boolean) | undefined {
  const sessions = surface.sessions;
  if (sessions === undefined) return undefined;
  let drawn: Set<string> | undefined;
  return (stripKey) => {
    if (stripKey === current) return true;
    if (drawn === undefined) {
      drawn = new Set<string>([current]);
      for (const session of sessions.Open()) drawn.add(session.id);
      const routed = sessions.Routed();
      if (routed) drawn.add(routed.id);
    }
    return drawn.has(stripKey);
  };
}

export function renderSessionHeader(surface: Surface, view: View, props: SlotProps): UiNode | null {
  const quota = surface.reads.quota;
  const settings = surface.reads.settings;
  // A render asks; the seam decides whether the topics moved. Neither call
  // blocks, and neither costs a server request while nothing changed.
  quota.ensure();
  settings.ensure();

  // One disclosure per session the host draws a header for, and never one for a
  // strip it stopped drawing: a slot's render is a slot's whole lifecycle, so
  // nothing else would ever hear that the strip went away
  // (`opencode.d.ts:7905-7913`). A strip that came with no session is filed under
  // the fallback key, which the host's own list never names, so it is left alone
  // rather than judged against sessions it does not know.
  const stripKey = props.sessionId ?? "routed";
  const live = props.sessionId === undefined ? undefined : drawnStrips(surface, props.sessionId);
  if (live !== undefined) releasePreviewDisclosures(surface, live);

  // The preview's own answer is part of the frame: the host keeps the subtree
  // its version names, so an open preview has to move that version.
  const disclosure = previewDisclosure(surface, stripKey, surface.fire);

  // The tokens are built once and pressed later, and their handlers close over
  // the session this render was given, so routing another session with the same
  // data has to rebuild them or a token opens the previous session.
  const version = `${quota.version()}|${settings.version()}|${props.sessionId}|${
    props.compact === true ? "compact" : "full"
  }|${props.active === false ? "idle" : "live"}|${disclosure.version()}`;

  return view.Memo("session-header-quota", version, () => {
    const snapshot = quota.data();
    if (snapshot === undefined) {
      const failure = quota.failure();
      // No answer, no card: whatever a previous frame opened has nothing to say.
      disclosure.reset();
      return failure === undefined
        ? null
        : failureNode(surface, view, failure.message, props.sessionId);
    }
    const preferences = preferencesOf(settings.data());
    const hiddenCards = settings.data()?.visibility.hiddenCards ?? [];
    const hiddenRows = settings.data()?.visibility.hiddenRows ?? [];
    // A refresh that did not land keeps the answer it had and sets the failure
    // beside it (`./state.ts`), and v1.4.0 called that answer stale for it:
    // `input.stale` was the read's own error
    // (`74e8fcfd:src/native/session-header-model.ts:534-539`,
    // `74e8fcfd:src/ui/view-model.ts:186-191`). No token is drawn for it.
    const failure = quota.failure();
    const tokens = headerTokens(snapshot, preferences, hiddenCards, hiddenRows, failure);
    // The same read built no preview card either (`:534-539`, `:551`), and the
    // preview decides that from the answer's own staleness, which is the one
    // field a failed read has no way to set on a snapshot it kept.
    const cards = previewCards(
      failure === undefined ? snapshot : { ...snapshot, stale: true },
      preferences,
      hiddenCards,
      hiddenRows,
      snapshot.temporal,
    );
    if (tokens.length === 0) {
      disclosure.reset();
      return null;
    }
    // v1.4.0 closed the preview when its timeline went inactive and when the
    // strip had no card left to list (`session-header-preview.ts:44-56`).
    if (cards.length === 0 || props.active === false) disclosure.reset();

    // The compact header is the host saying the title needs the room: three
    // tokens and a count, never a measured width, because the VM cannot measure.
    const visible = props.compact === true ? tokens.slice(0, COMPACT_TOKEN_COUNT) : tokens;
    const hiddenCount = tokens.length - visible.length;

    // The strip is an action row, so its members are a named group rather than a
    // list: a screen reader announces the set before the tokens inside it. This
    // is the strip's one name — v1.4.0 labelled its strip root once and nothing
    // inside it (`74e8fcfd:src/native/session-header-strip.tsx:44-46`).
    const marksLabel = `quota usage, ${tokens.length} ${
      tokens.length === 1 ? "provider" : "providers"
    }`;
    return ui.row(
      STRIP,
      {
        label: marksLabel,
        opacity: props.active === false ? 0.6 : 1,
      },
      [
        // One tooltip for the tokens, as v1.4.0 had one preview for the strip:
        // the plugin owns `open` (`api.md:2683`) and `disabled` turns the host's
        // own hover opening off (`api.md:2684`), because the host closes at once
        // and cannot wait the 120 ms the pointer needs to reach the content.
        ui.tooltip(
          {
            key: "tip-quota-preview",
            side: "bottom",
            align: "start",
            disabled: true,
            open: disclosure.open(),
          },
          [
            // Escape is a frame's business: `keys` reaches `onKey` while focus is
            // on the frame or inside it (`api.md:2193-2194`), which is the one
            // place this strip can hear it.
            ui.frame(
              {
                key: "quota-marks-frame",
                // One Tab stop for the whole strip, and the reason the panel
                // action is reachable at all: `focusGroup` makes the frame that
                // stop and lets the arrow keys move between the focusable
                // controls inside it, Space pressing the focused one
                // (`opencode.d.ts:1308-1311`). The controls are the tokens, as
                // v1.4.0's were its mark buttons
                // (`74e8fcfd:src/native/session-header-strip.tsx:70-92`).
                focusGroup: true,
                keys: ["Escape"],
                onKey: view.Handler(() => {
                  disclosure.close();
                }),
              },
              [
                ui.row(
                  MARKS,
                  {
                    key: MARKS_KEY,
                    // No name of its own: the strip's row above already says what
                    // this set is, and a second group carrying the same words had
                    // a screen reader announce them twice on the way in. The row
                    // is no focus stop either — the frame is — so pressing it
                    // stays a pointer path to the preview.
                    onHover: hoverHandler(view, "strip", disclosure),
                    // A press opens the preview: with no focus event to open on,
                    // this is the pointer's path to the same surface
                    // (`api.md:1470-1490` lists every event kind; none is focus).
                    onPress: view.Handler((event: UiEvent) => {
                      // A press that came from a token is that token's own — it
                      // opens the panel — so it must not open the preview a
                      // second time on the way through (`opencode.d.ts:439-441`:
                      // `key` is the element the event came from).
                      if (event.key !== undefined && event.key !== MARKS_KEY) return;
                      disclosure.press();
                    }),
                  },
                  [
                    ...visible.map((token) =>
                      tokenNode(surface, view, token, props.sessionId, disclosure),
                    ),
                    ...(hiddenCount > 0
                      ? [overflowNode(surface, view, hiddenCount, props.sessionId, disclosure)]
                      : []),
                  ],
                ),
              ],
            ),
            previewBody(cards, view, disclosure),
          ],
        ),
      ],
    );
  });
}
