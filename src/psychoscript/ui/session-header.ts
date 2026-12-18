/**
 * The session header's quota strip.
 *
 * It sits at `session.header`, after the title and before the host's own usage
 * figures, and it is the compact face of the same cards the panel draws: one
 * mark per provider, the plan window's ring and its number. Pressing a mark
 * reveals the dashboard panel for this session. Hovering the marks opens the
 * combined preview, which is their one tooltip: every card the quota
 * answer lists, with its mark, name, plan, account, peak text and every
 * percentage row it reports — the rings' windows and the auxiliary allowances
 * beside them. That is v1.4.0's popover in the host's own nodes
 * (`74e8fcfd:src/native/session-header.tsx:43-124`): one surface for the strip,
 * kept open while the pointer crosses into it.
 *
 * After the marks comes the range's peak/off-peak state: one chip per provider
 * the quota read found, carrying the phase the server evaluated when it
 * answered and, in its tooltip, each model's state and the transition the
 * payload names. Both halves are drawn from the one quota answer, so the strip
 * costs no request of its own.
 *
 * The strip draws nothing rather than a placeholder while the first read is in
 * flight — an empty slot costs no room in the header — and it reports a failed
 * read as one muted alert mark, never as a blank space where quota used to be.
 */
import type { SettingsSnapshot } from "../../contracts/dashboard.js";
import { formatClock } from "../../shared/date-format.js";
import { formatPercent } from "../../ui/format-no-intl.js";
import type { DisplayPreferences } from "../../ui/quota-semantics.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import {
  HINT,
  LABEL,
  NOTE,
  PREVIEW,
  PREVIEW_CARD,
  PREVIEW_FILL,
  PREVIEW_HEAD,
  PREVIEW_META,
  PREVIEW_META_TEXT,
  PREVIEW_ROW,
  PREVIEW_TRACK,
  STRIP,
  severityColor,
  TITLE,
  TOKEN,
  TOKEN_VALUE,
  TOOLTIP_ROW,
  VALUE,
} from "./design.js";
import {
  type PreviewDisclosure,
  type PreviewPart,
  previewDisclosure,
  releasePreviewDisclosures,
} from "./header-preview.js";
import {
  headerTokens,
  type PreviewCardView,
  type PreviewRowView,
  previewCards,
  type TemporalChipView,
  type TokenView,
  temporalChips,
} from "./model.js";
import { clampRingPercent } from "./percent.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/** The provider mark: theme ink, so it reads in every scheme. */
const MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 14, color: "icon-base" });

/** The tooltip's own column, for the one-line surfaces that keep their own. */
const TOOLTIP: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, maxW: 260 });

/** The marks themselves: the combined preview's trigger. */
const MARKS: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 2,
  align: "center",
});

/** The marks row's key, so a press can tell its own from a mark's. */
const MARKS_KEY = "quota-marks";

/** The failure mark keeps the strip's height without claiming a percentage. */
const FAILED: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  pad: 2,
  radius: 6,
  cursor: "pointer",
  hover: "surface-hover",
});

/** The peak/off-peak chip: a labelled capsule, never a press target. */
const CHIP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  pad: 2,
  radius: 6,
  fill: "surface-2",
});

const CHIP_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 10,
  color: "text-weak",
  noWrap: true,
});

function preferencesOf(settings: SettingsSnapshot | undefined): DisplayPreferences {
  return displayPreferencesFromValues(settings?.values ?? {});
}

/**
 * The mark's figure: the plan window's percentage when the server packed one,
 * else the first row the provider reports — a credit balance, for a provider
 * that bills in credits rather than in a window.
 */
function tokenValue(token: TokenView): UiNode | null {
  const primary = token.rings[0];
  if (primary !== undefined) {
    return ui.text(formatPercent(primary.percent), TOKEN_VALUE, {
      color: severityColor(primary.severity),
    });
  }
  const first = token.details[0];
  if (first === undefined) return null;
  return ui.text(first.valueText, TOKEN_VALUE, { color: "text-weak" });
}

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

function tokenNode(
  surface: Surface,
  view: View,
  token: TokenView,
  sessionId: string | undefined,
  compact: boolean,
  disclosure: PreviewDisclosure,
): UiNode {
  const primary = token.rings[0];
  return ui.row(
    TOKEN,
    {
      key: token.key,
      role: "button",
      label: token.ariaLabel,
      // Focus is opt-in, and this mark is a control: it is what the keyboard
      // reaches inside the frame's focus group, and the host presses it on Space
      // exactly as the pointer does (`opencode.d.ts:928-930`, `:1308-1311`).
      // v1.4.0's stops were its mark buttons for the same reason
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
      ui.icon(token.logoKey, MARK),
      primary === undefined
        ? null
        : ui.progressCircle({
            size: 12,
            strokeWidth: 2,
            track: "surface-4",
            percentage: clampRingPercent(primary.percent),
            progress: severityColor(primary.severity),
          }),
      compact ? null : tokenValue(token),
    ],
  );
}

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
        // The mark stands for this session's quota, so the panel opens in this
        // session's region: left to the routed session, a strip drawn on a
        // non-routed tab would open someone else's. The route the panel stands
        // on is kept, as 1.4.0's mark revealed without navigating
        // (`74e8fcfd:src/native/gui.tsx:200`).
        onPress: view.Handler(() => {
          surface.revealPanel(sessionId);
        }),
      },
      [ui.icon("circle-exclamation", MARK, { tone: "warning" })],
    ),
    ui.col(TOOLTIP, [ui.text("Quota unavailable", TITLE), ui.text(message, NOTE)]),
  ]);
}

/**
 * One provider's peak/off-peak chip: the phase in words, and behind it every
 * model the payload classified and when that model next changes.
 *
 * The chip is not a press target — it has nothing to open — so it is a labelled
 * group whose tooltip names the provider, whose accessible name carries the
 * phase and whose lines are the payload's own states. It keeps that tooltip
 * rather than joining the marks' combined preview: its lines are per model, not
 * per quota card, and a provider can have one without the other.
 */
function temporalChipNode(chip: TemporalChipView): UiNode {
  const lines: (UiNode | null)[] = [ui.text(chip.label, TITLE)];
  for (const line of chip.lines) {
    lines.push(
      ui.row(TOOLTIP_ROW, { key: `line-${line.key}` }, [
        ui.text(line.label, LABEL, { grow: 1, truncate: true }),
        ui.text(line.state, VALUE),
      ]),
    );
    if (line.change !== undefined) {
      lines.push(ui.text(`${line.label} changes at ${line.change}`, HINT));
    }
  }
  if (chip.lines.length === 0) {
    lines.push(ui.text("This provider reports no model to classify yet.", NOTE));
  }
  return ui.tooltip({ key: `tip-${chip.key}`, side: "bottom" }, [
    ui.row(CHIP, { key: chip.key, role: "group", label: chip.ariaLabel }, [
      ui.text(chip.phase, CHIP_TEXT),
    ]),
    ui.col(TOOLTIP, lines),
  ]);
}

/**
 * One row of the preview: its label, figure and reset, then its bar.
 *
 * v1.4.0's row drew the same four things in one list item
 * (`74e8fcfd:src/native/session-header.tsx:99-121`), the bar through the shared
 * `QuotaBar` at the row's displayed percentage (`quota-card.tsx:62-90`). Nothing
 * here takes a press: the preview is display only.
 */
function previewRowNode(row: PreviewRowView): UiNode {
  const meta: (UiNode | null)[] = [
    ui.text(row.label, LABEL, { key: `label-${row.rowId}`, grow: 1, truncate: true }),
    ui.text(row.valueText, VALUE, {
      key: `value-${row.rowId}`,
      color: severityColor(row.severity),
    }),
  ];
  if (row.countdown !== undefined) {
    meta.push(ui.text(`Resets in ${row.countdown}`, HINT, { key: `reset-${row.rowId}` }));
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
    ui.icon(card.logoKey, MARK, { key: `mark-${card.key}` }),
    ui.text(card.providerLabel, TITLE, { key: `name-${card.key}`, noWrap: true }),
  ];
  if (card.planLabel !== undefined) {
    head.push(ui.text(card.planLabel, PREVIEW_META_TEXT, { key: `plan-${card.key}` }));
  }
  if (card.accountLabel !== undefined) {
    head.push(ui.text(card.accountLabel, PREVIEW_META_TEXT, { key: `account-${card.key}` }));
  }
  if (card.peakText !== undefined) {
    head.push(ui.spacer({ key: `space-${card.key}` }));
    head.push(ui.text(card.peakText, HINT, { key: `peak-${card.key}` }));
  }
  return ui.col(PREVIEW_CARD, { key: `card-${card.key}` }, [
    ui.row(PREVIEW_HEAD, head),
    ...card.rows.map((row) => previewRowNode(row)),
  ]);
}

/**
 * The whole preview: every eligible card, in the strip's own order.
 *
 * Its own hover is reported so the pointer can leave the marks for the content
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
    // v1.4.0 separated two cards with a hairline (`session-header.css:181-185`).
    if (index > 0) children.push(ui.divider({ key: `divider-${card.key}` }));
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
 * Which strips the host is still drawing, asked of the host itself.
 *
 * A window draws the header of the session it routes and of every tab it keeps
 * mounted, which is what `Sessions.Routed()` and `Sessions.Open()` answer
 * (`opencode.d.ts:9822-9825`). A window that exposes no sessions service —
 * `surface.sessions` is optional — says nothing, and then no strip is released on
 * a guess. `current` is live by definition: it is the strip this frame is drawing.
 *
 * The answer is read on the first strip it has to judge and then kept for that
 * frame, so the frames that draw one strip never ask the host anything.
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

  // The marks are built once and pressed later, and their handlers close over
  // the session this render was given, so routing another session with the same
  // data has to rebuild them or a mark opens the previous session.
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
    // `74e8fcfd:src/ui/view-model.ts:186-191`). No mark is drawn for it.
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
    // The peak/off-peak half of the same answer: the phase the server evaluated
    // at this poll, and each model's own state. A clock in a render would make
    // the frame depend on when it was drawn, so the payload's own evaluation is
    // the state drawn and the next change is printed as the time it happens — in
    // the payload's host zone, never the window's.
    const offsetAt = surface.zoneOf(snapshot.utcOffsets);
    const chips = temporalChips(snapshot.temporal, preferences.temporalProviderOverrides, (ms) =>
      formatClock(ms, offsetAt),
    );
    if (tokens.length === 0 && chips.length === 0) {
      disclosure.reset();
      return null;
    }
    // v1.4.0 closed the preview when its timeline went inactive and when the
    // strip had no card left to list (`session-header-preview.ts:44-56`).
    if (cards.length === 0 || props.active === false) disclosure.reset();
    // The strip is an action row, so its members are a named group rather than a
    // list: a screen reader announces the set before the marks inside it. This
    // is the strip's one name — v1.4.0 labelled its strip root once and nothing
    // inside it (`74e8fcfd:src/native/session-header-strip.tsx:44-46`) — and it
    // names both halves here, because the chips are the strip's other set.
    const marksLabel = `quota usage, ${tokens.length} ${
      tokens.length === 1 ? "provider" : "providers"
    }`;
    const spoken: string[] = [];
    if (tokens.length > 0) spoken.push(marksLabel);
    if (chips.length > 0) {
      spoken.push(
        `peak and off-peak pricing, ${chips.length} ${chips.length === 1 ? "provider" : "providers"}`,
      );
    }
    return ui.row(
      STRIP,
      {
        label: spoken.join("; "),
        opacity: props.active === false ? 0.6 : 1,
      },
      [
        // One tooltip for the marks, as v1.4.0 had one preview for the strip:
        // the plugin owns `open` (`api.md:2683`) and `disabled` turns the host's
        // own hover opening off (`api.md:2684`), because the host closes at once
        // and cannot wait the 120 ms the pointer needs to reach the content. The
        // peak/off-peak chips stay outside this trigger: their lines are per
        // model, not per quota card, and each keeps the tooltip it already had.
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
                // (`opencode.d.ts:1308-1311`). The controls are the marks, as
                // v1.4.0's were its mark buttons
                // (`74e8fcfd:src/native/session-header-strip.tsx:70-92`); Tab
                // stopping on an unnamed role-less row opened the preview and
                // never reached a mark at all.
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
                      // A press that came from a mark is that mark's own — it opens
                      // the panel — so it must not open the preview a second time
                      // on the way through (`opencode.d.ts:439-441`: `key` is the
                      // element the event came from).
                      if (event.key !== undefined && event.key !== MARKS_KEY) return;
                      disclosure.press();
                    }),
                  },
                  tokens.map((token) =>
                    tokenNode(
                      surface,
                      view,
                      token,
                      props.sessionId,
                      props.compact === true,
                      disclosure,
                    ),
                  ),
                ),
              ],
            ),
            previewBody(cards, view, disclosure),
          ],
        ),
        ...chips.map((chip) => temporalChipNode(chip)),
      ],
    );
  });
}
