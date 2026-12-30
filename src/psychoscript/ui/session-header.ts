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
 * `ui.tooltip`, opened by the host's own hover: in 2.6.6 `plugin_host/ui/tooltip.rs`
 * only wires hover (353-381) and the explicit `open` flag (303-325), and a
 * `disabled` tooltip returns before either (293-301).
 *
 * The strip draws nothing rather than a placeholder while the first read is in
 * flight or after a failed one, and it reports a missing answer as one muted
 * alert mark, never as a blank space where quota used to be.
 */
import type { SettingsSnapshot } from "../../contracts/dashboard.js";
import { type DisplayPreferences, paceMarkerPercent } from "../../ui/quota-semantics.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import {
  NOTE,
  OVERFLOW,
  OVERFLOW_TEXT,
  PREVIEW,
  PREVIEW_BAR,
  PREVIEW_BAR_FILL,
  PREVIEW_BAR_REST,
  PREVIEW_CARD,
  PREVIEW_HEAD,
  PREVIEW_LABEL,
  PREVIEW_META,
  PREVIEW_META_TEXT,
  PREVIEW_PACE,
  PREVIEW_PACE_BORDER,
  PREVIEW_PACE_MARK,
  PREVIEW_PACE_OUTER_WIDTH,
  PREVIEW_PEAK,
  PREVIEW_PROVIDER,
  PREVIEW_RESET,
  PREVIEW_ROW,
  PREVIEW_VALUE,
  previewValueColor,
  STRIP,
  severityColor,
  TITLE,
  TOKEN,
} from "./design.js";
import {
  type HeaderPeak,
  headerTokens,
  nextPeakUpdateAt,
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

/**
 * The row hairline: `#303030` at 60% over the preview's `#232323`, as
 * `color-mix(in srgb, var(--qg-border) 60%, transparent)` resolved in 1.4.0
 * (`74e8fcfd:src/native/session-header.css:253-255`).
 */
const ROW_RULE_INK = "#2b2b2b";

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
 * the inner ring outward. The arc's colour is that ring's severity band, or
 * its explicit grey when header usage is grey.
 */
export function ringShapes(rings: TokenView["rings"], greyUsage = false): CanvasOp[] {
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
      stroke: severityColor(ring.severity, greyUsage),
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
  greyUsage: boolean,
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
        // The reveal moves no route — 1.4.0's slot handler opened the panel and
        // left its internal route alone (`74e8fcfd:src/native/gui.tsx:200`).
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
          shapes: ringShapes(token.rings, greyUsage),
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
        surface.revealPanel(sessionId);
      }),
    },
    [ui.text(`+${hiddenCount}`, OVERFLOW_TEXT)],
  );
}

/* The preview --------------------------------------------------------------- */

/**
 * The inner width of one preview row, and so of its bar.
 *
 * The host tooltip card pads 8 horizontally (`plugin_host/ui/tooltip.rs:568-575`),
 * and this column pads 3 more, matching 1.4.0's 1 px border plus 10 px padding:
 * 380 - 2 * 11 = 358.
 */
export const PREVIEW_BAR_WIDTH = 358;

/**
 * The bar's two segments, as 1.4.0's flex row drew them
 * (`74e8fcfd:src/ui/styles.css:1035-1068`): the filled share, a gap clamped to
 * half of either side (3 px at most), and the neutral remainder.
 *
 * Near 0% the gap shrinks with the fill, so a 1% row stays a sliver; at 0 the
 * fill is nothing and the track is whole. At 100% the gap is 0, the fill is the
 * whole row and the remainder is not drawn.
 */
export function barSegments(percent: number): { gap: number; fill: number } {
  const position = (clampRingPercent(percent) / 100) * PREVIEW_BAR_WIDTH;
  const gap = Math.min(3, position / 2, (PREVIEW_BAR_WIDTH - position) / 2);
  return { gap, fill: Math.max(0, position - gap / 2) };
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
function previewRowNode(
  row: PreviewRowView,
  displayMode: DisplayPreferences["percentMode"],
  greyUsage: boolean,
): UiNode {
  const meta: (UiNode | null)[] = [
    ui.text(row.label, PREVIEW_LABEL, { key: `label-${row.rowId}` }),
    ui.text(row.valueText, PREVIEW_VALUE, {
      key: `value-${row.rowId}`,
      color: previewValueColor(row.severity, greyUsage),
    }),
  ];
  if (row.countdown !== undefined) {
    meta.push(ui.spacer({ key: `gap-${row.rowId}` }));
    meta.push(ui.text(`Resets in ${row.countdown}`, PREVIEW_RESET, { key: `reset-${row.rowId}` }));
  }
  const segments = barSegments(row.percent);
  const pace =
    row.pacePercent === undefined ? undefined : paceMarkerPercent(row.pacePercent, displayMode);
  const paceCenter =
    pace === undefined ? undefined : Math.round((clampRingPercent(pace) / 100) * PREVIEW_BAR_WIDTH);
  const paceLeft =
    paceCenter === undefined
      ? undefined
      : Math.max(
          0,
          Math.min(
            PREVIEW_BAR_WIDTH - PREVIEW_PACE_OUTER_WIDTH,
            paceCenter - PREVIEW_PACE_OUTER_WIDTH / 2,
          ),
        );
  return ui.col(PREVIEW_ROW, { key: `row-${row.rowId}` }, [
    ui.row(PREVIEW_META, meta),
    ui.row(PREVIEW_BAR, { key: `bar-${row.rowId}`, gap: segments.gap }, [
      segments.fill > 0
        ? ui.box({
            ...PREVIEW_BAR_FILL,
            w: segments.fill,
            fill: severityColor(row.severity, greyUsage),
          })
        : null,
      clampRingPercent(row.percent) < 100 ? ui.box(PREVIEW_BAR_REST) : null,
      paceLeft === undefined
        ? null
        : ui.box(
            {
              ...PREVIEW_PACE,
              key: `pace-${row.rowId}`,
              pin: { left: paceLeft, top: 0 },
            },
            [
              ui.box({
                ...PREVIEW_PACE_MARK,
                key: `pace-mark-${row.rowId}`,
                pin: { left: PREVIEW_PACE_BORDER, top: 0 },
              }),
            ],
          ),
    ]),
  ]);
}

/** One card of the preview: its head, then every row it stands for. */
function previewCardNode(
  card: PreviewCardView,
  displayMode: DisplayPreferences["percentMode"],
  greyUsage: boolean,
): UiNode {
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
  const body: (UiNode | null)[] = [ui.row(PREVIEW_HEAD, head)];
  card.rows.forEach((row, index) => {
    // 1.4.0 ruled between two rows of a card
    // (`74e8fcfd:src/native/session-header.css:253-255`).
    if (index > 0) body.push(ui.divider({ key: `rule-${row.rowId}`, color: ROW_RULE_INK }));
    body.push(previewRowNode(row, displayMode, greyUsage));
  });
  return ui.col(PREVIEW_CARD, { key: `card-${card.key}` }, body);
}

/**
 * The whole preview: every eligible card, in the strip's own order.
 *
 * The host opens it on hover and dismisses it on Escape or when the pointer
 * leaves the trigger (`plugin_host/ui/tooltip.rs:353-381`, `:398-416`), and the
 * card it draws is inert (`:580`), so there is no press inside to keep it open
 * for: the preview holds no control of its own.
 */
function previewBody(
  cards: readonly PreviewCardView[],
  displayMode: DisplayPreferences["percentMode"],
  greyUsage: boolean,
): UiNode {
  const children: (UiNode | null)[] = [];
  cards.forEach((card, index) => {
    // v1.4.0 separated two cards with a hairline
    // (`74e8fcfd:src/native/session-header.css:181-185`).
    if (index > 0) children.push(ui.divider({ key: `divider-${card.key}`, color: "#303030" }));
    children.push(previewCardNode(card, displayMode, greyUsage));
  });
  return ui.col(PREVIEW, { key: "quota-preview" }, children);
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
 * One pending peak timer per surface, and the instant it waits for.
 *
 * The state lives outside a render because a render cannot hold any: the
 * contract's `View` offers no timer, and a slot's render is its whole lifecycle
 * (`opencode.d.ts:7905-7913`). Releasing it is the window's disposal, wired in
 * `./contributions.ts`.
 */
interface PeakTimer {
  atMs?: number;
  handle?: ReturnType<typeof setTimeout>;
}

const peakTimers = new WeakMap<Surface, PeakTimer>();

/** The host timeout is one-shot and bounded to a signed 32-bit millisecond count. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Arms the one timer for the next Peak boundary, or clears it when none is known.
 *
 * It is 1.4.0's reactive effect (`74e8fcfd:src/native/session-header-source.ts:134-146`):
 * the peak dot and its text move with the wall clock, not with the data, so the
 * boundary asks for a redraw and the next render recomputes both. An unchanged
 * boundary keeps the timer already pending. Every session view of the window
 * shares it, so an inactive one arms it too: clearing it there would take it
 * from the view that is being looked at.
 */
export function armPeakTimer(surface: Surface, atMs: number | undefined, nowMs: number): void {
  let entry = peakTimers.get(surface);
  if (entry === undefined) {
    entry = {};
    peakTimers.set(surface, entry);
  }
  if (entry.atMs === atMs) return;
  if (entry.handle !== undefined) clearTimeout(entry.handle);
  entry.handle = undefined;
  entry.atMs = atMs;
  if (atMs === undefined) return;
  const delayMs = Math.min(Math.max(0, atMs - nowMs), MAX_TIMEOUT_MS);
  entry.handle = setTimeout(() => {
    entry.handle = undefined;
    entry.atMs = undefined;
    surface.fire();
  }, delayMs);
}

/** Releases the pending timer: the window's half is going away. */
export function releasePeakTimer(surface: Surface): void {
  const entry = peakTimers.get(surface);
  if (entry === undefined) return;
  if (entry.handle !== undefined) clearTimeout(entry.handle);
  peakTimers.delete(surface);
}

export function renderSessionHeader(surface: Surface, view: View, props: SlotProps): UiNode | null {
  const quota = surface.reads.quota;
  const settings = surface.reads.settings;
  // A render asks; the seam decides whether the topics moved. Neither call
  // blocks, and neither costs a server request while nothing changed.
  quota.ensure();
  settings.ensure();

  // 1.4.0's view was empty until the settings answer arrived
  // (`74e8fcfd:src/native/session-header-source.ts:92-96`): drawing with the
  // defaults would flash the wrong percent mode and bring back cards the reader
  // hid, and a failed settings read would leave them there.
  const settingsSnapshot = settings.data();
  if (settingsSnapshot === undefined) return null;

  const snapshot = quota.data();
  if (snapshot === undefined) {
    const failure = quota.failure();
    return failure === undefined
      ? null
      : failureNode(surface, view, failure.message, props.sessionId);
  }

  // The peak state moves with the clock between polls, so it is measured now,
  // and one timer waits for the next boundary that could change it. A held
  // answer after a failed re-read is still a good answer: 1.4.0's only
  // invalidation was the snapshot's own staleness
  // (`74e8fcfd:src/native/session-header-source.ts:104-112`).
  const nowMs = Date.now();
  const preferences = preferencesOf(settingsSnapshot);
  const greyUsage = preferences.greySessionHeaderUsage === true;
  const hiddenCards = settingsSnapshot.visibility.hiddenCards;
  const hiddenRows = settingsSnapshot.visibility.hiddenRows;
  const tokens = headerTokens(snapshot, preferences, hiddenCards, hiddenRows, nowMs);
  const cards = previewCards(snapshot, preferences, hiddenCards, hiddenRows, nowMs);
  armPeakTimer(
    surface,
    nextPeakUpdateAt(snapshot.temporal, preferences.temporalProviderOverrides, nowMs),
    nowMs,
  );
  if (tokens.length === 0) return null;

  // The compact header is the host saying the title needs the room: three
  // tokens and a count, never a measured width, because the VM cannot measure.
  const visible = props.compact === true ? tokens.slice(0, COMPACT_TOKEN_COUNT) : tokens;
  const hiddenCount = tokens.length - visible.length;

  const frame = ui.frame({ key: "quota-marks-frame", focusGroup: true }, [
    ui.row(MARKS, { key: MARKS_KEY }, [
      ...visible.map((token) => tokenNode(surface, view, token, props.sessionId, greyUsage)),
      ...(hiddenCount > 0 ? [overflowNode(surface, view, hiddenCount, props.sessionId)] : []),
    ]),
  ]);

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
      // One tooltip for the tokens, as v1.4.0 had one preview for the strip.
      // No `open` and no `disabled`: the host opens it on hover and ignores a
      // disabled one entirely (`plugin_host/ui/tooltip.rs:293-301`, `:353-381`),
      // and a preview with nothing to press needs no forced state. With no
      // card to list there is no tooltip at all. It is never built inside a
      // `view.Memo`: the host opens the tooltip by rebuilding it, and a memo
      // would replay the closed node for the same version.
      cards.length === 0
        ? frame
        : ui.tooltip({ key: "tip-quota-preview", side: "bottom", align: "start" }, [
            frame,
            previewBody(cards, preferences.percentMode, greyUsage),
          ]),
    ],
  );
}
