/**
 * The session header's quota strip.
 *
 * It sits at `session.header`, after the title and before the host's own usage
 * figures, and it is the compact face of the same cards the panel draws: one
 * mark per provider, the plan window's ring and its number. Pressing a mark
 * reveals the dashboard panel for this session; hovering it names every window
 * the mark stands for.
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
import { formatPercent } from "../../ui/format.js";
import type { DisplayPreferences } from "../../ui/quota-semantics.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import {
  HINT,
  LABEL,
  NOTE,
  STRIP,
  severityColor,
  TITLE,
  TOKEN,
  TOKEN_VALUE,
  TOOLTIP_ROW,
  VALUE,
} from "./design.js";
import {
  type DetailView,
  headerTokens,
  type TemporalChipView,
  type TokenView,
  temporalChips,
} from "./model.js";
import { clampRingPercent } from "./percent.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/** The provider mark: theme ink, so it reads in every scheme. */
const MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 14, color: "icon-base" });

/** The tooltip's own column. */
const TOOLTIP: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, maxW: 260 });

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

/** What the tooltip's row says for one line. */
function detailLine(detail: DetailView): UiNode {
  return ui.row(TOOLTIP_ROW, { key: `line-${detail.rowId}` }, [
    ui.text(detail.label, LABEL, { grow: 1, truncate: true }),
    ui.text(detail.valueText, VALUE, { color: severityColor(detail.severity) }),
  ]);
}

/** The whole mark's story: every window, its figure, and when it resets. */
function tooltipBody(token: TokenView): UiNode {
  const children: (UiNode | null)[] = [ui.text(token.providerLabel, TITLE)];
  for (const detail of token.details) children.push(detailLine(detail));
  for (const detail of token.details) {
    if (detail.countdown === undefined) continue;
    children.push(ui.text(`${detail.label} resets in ${detail.countdown}`, HINT));
  }
  if (token.details.length === 0) {
    children.push(ui.text("This provider reports no rows yet.", NOTE));
  }
  return ui.col(TOOLTIP, children);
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

function tokenNode(
  surface: Surface,
  view: View,
  token: TokenView,
  sessionId: string | undefined,
  compact: boolean,
): UiNode {
  const primary = token.rings[0];
  const trigger = ui.row(
    TOKEN,
    {
      key: token.key,
      role: "button",
      label: token.ariaLabel,
      onPress: view.Handler(() => {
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
  return ui.tooltip({ key: `tip-${token.key}`, side: "bottom" }, [trigger, tooltipBody(token)]);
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
        // The mark stands for this session's quota, so it opens this session's
        // panel: left to the routed session, a strip drawn on a non-routed tab
        // would open someone else's.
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
 * phase and whose lines are the payload's own states.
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

export function renderSessionHeader(surface: Surface, view: View, props: SlotProps): UiNode | null {
  const quota = surface.reads.quota;
  const settings = surface.reads.settings;
  // A render asks; the seam decides whether the topics moved. Neither call
  // blocks, and neither costs a server request while nothing changed.
  quota.ensure();
  settings.ensure();

  // The marks are built once and pressed later, and their handlers close over
  // the session this render was given, so routing another session with the same
  // data has to rebuild them or a mark opens the previous session.
  const version = `${quota.version()}|${settings.version()}|${props.sessionId}|${
    props.compact === true ? "compact" : "full"
  }|${props.active === false ? "idle" : "live"}`;

  return view.Memo("session-header-quota", version, () => {
    const snapshot = quota.data();
    if (snapshot === undefined) {
      const failure = quota.failure();
      return failure === undefined
        ? null
        : failureNode(surface, view, failure.message, props.sessionId);
    }
    const preferences = preferencesOf(settings.data());
    const tokens = headerTokens(
      snapshot,
      preferences,
      settings.data()?.visibility.hiddenCards ?? [],
      settings.data()?.visibility.hiddenRows ?? [],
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
    if (tokens.length === 0 && chips.length === 0) return null;
    // The strip is an action row, so its members are a named group rather than a
    // list: a screen reader announces the set before the marks inside it.
    const spoken: string[] = [];
    if (tokens.length > 0) {
      spoken.push(
        `quota usage, ${tokens.length} ${tokens.length === 1 ? "provider" : "providers"}`,
      );
    }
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
        ...tokens.map((token) =>
          tokenNode(surface, view, token, props.sessionId, props.compact === true),
        ),
        ...chips.map((chip) => temporalChipNode(chip)),
      ],
    );
  });
}
