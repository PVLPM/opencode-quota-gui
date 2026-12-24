import type { JSX } from "solid-js";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { orderCardsByPreference } from "../../contracts/card-order";
import type {
  DashboardDataSource,
  DeleteImportedHistoryResult,
  ImportPreview,
  JsonValue,
  SettingsSnapshot,
} from "../../contracts/dashboard";
import { AUTO_RESUME_SUPPORTED_PROVIDERS } from "../../contracts/provider-auto-resume";
import { orderRowsByPreference } from "../../contracts/row-order";
import {
  effectiveHiddenRowIds,
  materializeLegacyHiddenRowsForCard,
} from "../../contracts/row-visibility";
import type { TemporalStatusSnapshot } from "../../contracts/temporal";
import type { UsageImportHarness } from "../../contracts/usage";
import { BuildAbout } from "../components/build-info";
import { EyeToggle } from "../components/eye-toggle";
import { GripDotsIcon } from "../components/icons";
import { ProviderLogo } from "../components/provider-logo";
import { TemporalInfoButton, temporalProviderLabel } from "../components/temporal-status";
import type { Toaster } from "../components/toast";
import {
  Button,
  Icon,
  SegmentedControl,
  SegmentedControlItem,
  Switch,
  TextInput,
  Tooltip,
} from "../opencode-ui";
import { accountLabelDisambiguates } from "../quota-semantics";
import {
  applyConflict,
  applyWriteResult,
  cardIdentityLabel,
  dirtyKeys,
  fieldErrors,
  initialDraft,
  isInheritedProviderHidden,
  keyboardMovedCardOrder,
  NATIVE_QUOTA_ALERT_KEYS,
  nativeQuotaPolicyNumericErrors,
  OPENCODE_GO_WINDOWS,
  parseIntegerInput,
  parseNumberInput,
  parseProviderIds,
  providerSelection,
  rowOrderFromValue,
  SETTINGS_FIELDS,
  SETTINGS_GROUPS,
  type SettingsDraft,
  type SettingsField,
  settingProvenanceNote,
  showCardKeepingKnownSiblingsHidden,
  stringList,
  temporalProviderOverridesFromValue,
  toggleHiddenCard,
  toPatch,
  visibilityAccountLabel,
  windowSelection,
} from "../settings-model";
import { createCardSorter, type SortableCardNodes } from "../sortable-cards";
import { describeError, isConfigChangedError } from "../view-model";
import type { VisibilityCard, VisibilityCatalog, VisibilityRow } from "../visibility-catalog";

export type { VisibilityCard, VisibilityCatalog, VisibilityRow } from "../visibility-catalog";

/**
 * The two opt-in harnesses whose imported history Settings can delete. The
 * switches stay above; deletion never touches them.
 */
const IMPORTED_HISTORY_TARGETS: readonly { harness: UsageImportHarness; label: string }[] = [
  { harness: "claude-code", label: "Claude Code" },
  { harness: "codex", label: "Codex" },
];

function importedHistorySummary(label: string, result: DeleteImportedHistoryResult): string {
  const invocations = `${result.invocations} imported ${result.invocations === 1 ? "invocation" : "invocations"}`;
  const windows =
    result.rateLimitSeries > 0
      ? ` and ${result.rateLimitSeries} imported quota ${result.rateLimitSeries === 1 ? "window" : "windows"}`
      : "";
  return `Deleted ${invocations}${windows} for ${label}.`;
}

/**
 * The providers auto-resume can read, as marks under its help sentence.
 *
 * The ids are the registration metadata's, mirrored in the contract because
 * this layer cannot import it; a provider with no artwork gets the neutral
 * mark from `ProviderLogo`. The trigger is focusable, so the tooltip opens on
 * keyboard focus as well as hover.
 */
function AutoResumeProviderLogos(): JSX.Element {
  return (
    <span class="qg-provider-logos">
      <For each={AUTO_RESUME_SUPPORTED_PROVIDERS}>
        {(provider) => (
          <Tooltip value={provider.label} triggerTabIndex={0} class="qg-provider-logos__item">
            <span class="sr-only">{provider.label}</span>
            <ProviderLogo providerId={provider.id} />
          </Tooltip>
        )}
      </For>
    </span>
  );
}

/**
 * Settings (design spec §5.4, §7, §10; R14, R15).
 *
 * Grouped fields with inline validation, an inherited-source note per key, and
 * a save bar enabled only on change: the patch travels with `expectedRevision`,
 * `null` clears a key, and a 409 refetches, keeps the edits, and says the
 * settings changed elsewhere. The URL stays read-only, and the import
 * action is a preview → apply flow for eligible actual legacy sources.
 */
export function SettingsView(props: {
  snapshot: SettingsSnapshot;
  client: DashboardDataSource;
  toaster: Toaster;
  catalog: VisibilityCatalog;
  temporal?: TemporalStatusSnapshot;
  /** Re-reads the file; resolves whether the fresh payload was applied. */
  onReload: () => Promise<boolean>;
  /**
   * Exposes the canonical `dashboard.enabled` switch. Web deliberately hides it
   * — the listener it stops is the one serving that page — while a native host
   * can turn the fallback surface on or off. The row rides the shared draft,
   * save bar and revision/conflict path; only its placement is host-opted-in.
   */
  webDashboardToggle?: boolean;
  /**
   * Exposes native quota alert settings. Native Settings opts in; the Web
   * shell keeps its existing field set.
   */
  nativeQuotaAlerts?: boolean;
  /** Optional host action shown at the bottom of About. */
  aboutAction?: JSX.Element;
}): JSX.Element {
  const [draft, setDraft] = createSignal<SettingsDraft>(initialDraft(props.snapshot.revision));
  const [busy, setBusy] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  /** Why the last save failed; stays until the next edit, save or discard. */
  const [saveError, setSaveError] = createSignal<string>();
  /** A conflict whose re-read failed: the draft's revision is known to be old. */
  let revisionUnknown = false;
  const [thresholdText, setThresholdText] = createSignal<string>();
  const [cooldownText, setCooldownText] = createSignal<string>();
  const [preview, setPreview] = createSignal<ImportPreview | undefined>(undefined);
  const [previewError, setPreviewError] = createSignal<string | undefined>(undefined);
  const [openingFile, setOpeningFile] = createSignal(false);
  const [openFileError, setOpenFileError] = createSignal<string | undefined>();
  const [providerText, setProviderText] = createSignal(
    providerSelection(props.snapshot.values.enabledProviders).ids.join(", "),
  );
  /**
   * Imported-history deletion is a separate action from the import switches, so
   * it keeps its own confirmation and outcome state. Nothing here is a draft
   * edit: a delete applies immediately and never rides the Save bar.
   */
  const [deleteConfirm, setDeleteConfirm] = createSignal<UsageImportHarness | undefined>();
  const [deletingHarness, setDeletingHarness] = createSignal<UsageImportHarness | undefined>();
  const [deleteOutcomes, setDeleteOutcomes] = createSignal<
    Partial<Record<UsageImportHarness, { tone: "success" | "error"; message: string }>>
  >({});

  /**
   * The snapshot prop is reactive: a `settings.changed` refresh, a reconnect
   * refetch, or the reload after a 409 replaces it without remounting this
   * editor. A clean draft adopts the fresh revision; a draft with dirty edits
   * keeps them and records the revision the server will now accept, so an
   * explicit Save is checked against the file that is actually on disk. Edits
   * the fresh file already contains are not dirty any more, so they collapse
   * into a clean draft instead of overwriting the same value again.
   */
  createEffect(
    on(
      () => props.snapshot.revision,
      (revision) => {
        setDraft((current) => {
          if (current.revision === revision) return current;
          const stillDirty = dirtyKeys(current, props.snapshot.values, props.snapshot.writable);
          return stillDirty.length === 0
            ? initialDraft(revision)
            : applyConflict(current, revision);
        });
      },
    ),
  );

  // Raw text belongs to the current policy draft, including invalid/empty edits.
  createEffect(() => {
    if (!("nativeQuotaNotifications" in draft().edits)) {
      setThresholdText(undefined);
      setCooldownText(undefined);
    }
  });

  /**
   * The provider text box mirrors the inherited selection while the field is
   * clean, so a refreshed snapshot shows up there too. Once the user has typed
   * — the key is edited — their text belongs to them and a refresh must not
   * drop it; switching modes or discarding puts the box back on the file.
   */
  createEffect(
    on(
      () => props.snapshot.values.enabledProviders,
      (value) => {
        if ("enabledProviders" in draft().edits) return;
        setProviderText(providerSelection(value).ids.join(", "));
      },
    ),
  );

  const editableFields = createMemo(() =>
    SETTINGS_FIELDS.filter(
      (field) =>
        !field.hidden &&
        field.control !== "readonly" &&
        props.snapshot.writable.includes(field.key),
    ),
  );
  /** The canonical Web switch is hidden from generic rendering on purpose. */
  const webDashboardField = (): SettingsField | undefined =>
    SETTINGS_FIELDS.find((field) => field.key === "dashboard.enabled");
  /** Native-only rows also validate through the same draft and save bar. */
  const nativeAlertFields = createMemo(() =>
    props.nativeQuotaAlerts
      ? SETTINGS_FIELDS.filter(
          (field) =>
            (NATIVE_QUOTA_ALERT_KEYS as readonly string[]).includes(field.key) &&
            props.snapshot.writable.includes(field.key),
        )
      : [],
  );
  const dirty = createMemo(() =>
    dirtyKeys(draft(), props.snapshot.values, props.snapshot.writable),
  );

  // A later read that holds every edit (the unanswered write did land) ends the error.
  createEffect(
    on(
      () => props.snapshot,
      () => {
        if (dirty().length === 0) setSaveError(undefined);
      },
      { defer: true },
    ),
  );
  const errors = createMemo(() =>
    fieldErrors(draft(), [...editableFields(), ...nativeAlertFields()]),
  );
  const errorFor = (key: string) => errors().find((error) => error.key === key)?.message;
  const fieldValue = (field: SettingsField): JsonValue | undefined =>
    field.key in draft().edits ? draft().edits[field.key] : props.snapshot.values[field.key];

  const sourceNote = (key: string): string | undefined =>
    settingProvenanceNote(props.snapshot, key);

  function edit(key: string, value: JsonValue | undefined): void {
    setSaveError(undefined);
    setDraft((current) => ({ ...current, edits: { ...current.edits, [key]: value } }));
  }

  function discard(): void {
    setSaveError(undefined);
    setDraft(initialDraft(props.snapshot.revision));
    setProviderText(providerSelection(props.snapshot.values.enabledProviders).ids.join(", "));
  }

  const CHANGED_ELSEWHERE =
    "Settings changed elsewhere. Your edits were kept — review them against the latest file.";

  /** The fresh file already holds the edits: nothing is left to write. */
  function saved(): void {
    setDraft(initialDraft(props.snapshot.revision));
    props.toaster.push("success", "Global settings saved.");
  }

  /** A toast that passes, and a line in the save bar that stays. */
  function failSave(message: string): void {
    setSaveError(message);
    props.toaster.push("error", message);
  }

  async function write(resent: boolean): Promise<void> {
    const revision = draft().revision;
    try {
      const result = await props.client.saveSettings({
        patch: toPatch(draft(), dirty()),
        expectedRevision: revision,
      });
      setDraft(applyWriteResult(result));
      props.toaster.push("success", "Global settings saved.");
      await props.onReload();
    } catch (error) {
      // The reply may be what was lost, so the file is asked before anything else.
      const read = await props.onReload();
      if (read && dirty().length === 0) return saved();
      if (isConfigChangedError(error)) {
        if (!read) {
          revisionUnknown = true;
          failSave(
            "Settings changed elsewhere, but the latest file could not be read. Your edits were kept.",
          );
          return;
        }
        setDraft((current) => applyConflict(current, props.snapshot.revision));
        failSave(CHANGED_ELSEWHERE);
        return;
      }
      if (read && !resent && props.snapshot.revision === revision) return write(true);
      failSave(describeError(error));
    }
  }

  async function save(): Promise<void> {
    if (dirty().length === 0) return;
    setSaveError(undefined);
    setBusy(true);
    setSaving(true);
    try {
      if (revisionUnknown) {
        const old = draft().revision;
        if (!(await props.onReload())) {
          failSave("The latest settings file could not be read. Your edits were kept.");
          return;
        }
        revisionUnknown = false;
        // The file moved on unseen: the user reviews it before anything is written.
        if (props.snapshot.revision !== old) {
          if (dirty().length === 0) return saved();
          failSave(CHANGED_ELSEWHERE);
          return;
        }
      }
      await write(false);
    } finally {
      setSaving(false);
      setBusy(false);
    }
  }

  async function openSettingsFile(): Promise<void> {
    if (openingFile()) return;
    setOpenFileError(undefined);
    if (!props.client.openSettingsFile) {
      setOpenFileError("Opening the settings file is not available with this server.");
      return;
    }
    setOpeningFile(true);
    try {
      await props.client.openSettingsFile();
    } catch (error) {
      setOpenFileError(describeError(error));
    } finally {
      setOpeningFile(false);
    }
  }

  async function previewImport(): Promise<void> {
    setBusy(true);
    setPreviewError(undefined);
    try {
      setPreview(await props.client.importPreview());
    } catch (error) {
      setPreviewError(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  async function applyImport(): Promise<void> {
    const current = preview();
    if (!current) return;
    setBusy(true);
    try {
      const result = await props.client.importApply({ expectedRevision: current.expectedRevision });
      setPreview(undefined);
      setDraft(applyWriteResult(result));
      props.toaster.push("success", "Copied to the global settings file.");
      await props.onReload();
    } catch (error) {
      props.toaster.push(
        "error",
        isConfigChangedError(error)
          ? "The settings file changed since the preview. Preview the import again."
          : describeError(error),
      );
    } finally {
      setBusy(false);
    }
  }

  function setDeleteOutcome(
    harness: UsageImportHarness,
    outcome: { tone: "success" | "error"; message: string } | undefined,
  ): void {
    setDeleteOutcomes((current) => {
      const next = { ...current };
      if (outcome === undefined) delete next[harness];
      else next[harness] = outcome;
      return next;
    });
  }

  /** Confirm-then-delete for one harness; the switches are never written here. */
  async function deleteImportedHistory(harness: UsageImportHarness): Promise<void> {
    const remove = props.client.deleteImportedHistory;
    if (remove === undefined || deletingHarness() !== undefined) return;
    const label = IMPORTED_HISTORY_TARGETS.find((entry) => entry.harness === harness)?.label ?? "";
    setDeleteConfirm(undefined);
    setDeletingHarness(harness);
    setDeleteOutcome(harness, undefined);
    try {
      const result = await remove(harness);
      setDeleteOutcome(harness, {
        tone: "success",
        message: importedHistorySummary(label, result),
      });
    } catch (error) {
      setDeleteOutcome(harness, { tone: "error", message: describeError(error) });
    } finally {
      setDeletingHarness(undefined);
    }
  }

  /** Individual card identity is shared with Quota; all changes remain drafts. */
  const [draggingCardId, setDraggingCardId] = createSignal<string | undefined>();
  const [provisionalOrder, setProvisionalOrder] = createSignal<string[] | undefined>();
  const [cardOrderAnnouncement, setCardOrderAnnouncement] = createSignal("");
  let visibilityList: HTMLFieldSetElement | undefined;
  const cardNodes = new Map<string, Partial<SortableCardNodes>>();

  const valueForKey = (key: string): JsonValue | undefined =>
    key in draft().edits ? draft().edits[key] : props.snapshot.values[key];
  const hiddenCardIds = () => stringList(valueForKey("dashboard.hiddenCards"));
  const hiddenCardSet = createMemo(() => new Set(hiddenCardIds()));
  const hiddenRowIds = () => stringList(valueForKey("dashboard.hiddenRows"));
  const cardOrderWritable = () => props.snapshot.writable.includes("dashboard.cardOrder");
  const hiddenCardsWritable = () => props.snapshot.writable.includes("dashboard.hiddenCards");
  const hiddenRowsWritable = () => props.snapshot.writable.includes("dashboard.hiddenRows");
  const temporalProviderOverrides = () =>
    temporalProviderOverridesFromValue(valueForKey("dashboard.temporalProviderOverrides"));
  const temporalWritable = () =>
    props.snapshot.writable.includes("dashboard.temporalProviderOverrides");

  /**
   * Explicit choices persist as a sparse map. An absent provider follows
   * discovery, so a newly connected account defaults on without a write.
   */
  function toggleTemporalProvider(providerId: string, current: boolean): void {
    if (!temporalWritable() || busy()) return;
    edit("dashboard.temporalProviderOverrides", {
      ...temporalProviderOverrides(),
      [providerId]: !current,
    });
  }

  const orderedCards = createMemo(() =>
    orderCardsByPreference(
      props.catalog.cards,
      stringList(valueForKey("dashboard.cardOrder")),
      stringList(valueForKey("dashboard.providerOrder")),
    ),
  );
  const displayCards = createMemo(() =>
    provisionalOrder()
      ? orderCardsByPreference(orderedCards(), provisionalOrder())
      : orderedCards(),
  );

  function inheritedHidden(card: VisibilityCard): boolean {
    return isInheritedProviderHidden(card, hiddenCardSet(), props.catalog.cards);
  }

  function toggleCardEye(card: VisibilityCard): void {
    if (!hiddenCardsWritable() || busy()) return;
    const hidden = hiddenCardIds();
    edit(
      "dashboard.hiddenCards",
      inheritedHidden(card) || hidden.includes(card.cardId)
        ? showCardKeepingKnownSiblingsHidden(hidden, card, props.catalog.cards)
        : toggleHiddenCard(hidden, card.cardId),
    );
  }

  /** Row state is independent of the provider eye and never cleared by it. */
  function toggleRowEye(card: VisibilityCard, row: VisibilityRow): void {
    if (!hiddenRowsWritable() || busy()) return;
    const hidden = materializeLegacyHiddenRowsForCard(
      card.cardId,
      hiddenRowIds(),
      card.rows.flatMap((entry) => [entry.id, ...(entry.aliases ?? [])]),
    );
    const aliases = row.aliases ?? [];
    const hiddenSet = new Set(hidden);
    const isHidden = hiddenSet.has(row.id) || aliases.some((id) => hiddenSet.has(id));
    const remaining = hidden.filter((id) => id !== row.id && !aliases.includes(id));
    edit("dashboard.hiddenRows", isHidden ? remaining : [...remaining, row.id]);
  }

  function writeCardOrder(next: string[], movedId: string): void {
    const current = orderedCards().map((card) => card.cardId);
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    const unknown = stringList(valueForKey("dashboard.cardOrder")).filter(
      (id) => !current.includes(id),
    );
    edit("dashboard.cardOrder", [...next, ...new Set(unknown)]);
    const card = props.catalog.cards.find((entry) => entry.cardId === movedId);
    if (card)
      setCardOrderAnnouncement(
        `${cardIdentityLabel(card)} moved to position ${next.indexOf(movedId) + 1} of ${next.length}.`,
      );
  }
  const sorter = createCardSorter({
    ids: () => orderedCards().map((card) => card.cardId),
    container: () => visibilityList,
    nodes: (id) => {
      const nodes = cardNodes.get(id);
      return nodes?.slot && nodes.card && nodes.grip
        ? { slot: nodes.slot, card: nodes.card, grip: nodes.grip }
        : undefined;
    },
    enabled: () => cardOrderWritable() && !busy() && draggingRowId() === undefined,
    preview: setProvisionalOrder,
    active: setDraggingCardId,
    commit: writeCardOrder,
  });
  onCleanup(() => sorter.dispose());
  createEffect(() => {
    orderedCards();
    busy();
    sorter.cancel();
  });

  function registerNode<K extends keyof SortableCardNodes>(
    id: string,
    key: K,
    node: SortableCardNodes[K],
  ): void {
    const nodes = cardNodes.get(id) ?? {};
    nodes[key] = node;
    cardNodes.set(id, nodes);
  }

  function onCardGrabKey(event: KeyboardEvent, card: VisibilityCard): void {
    if (event.key === "Escape") {
      sorter.cancel();
      return;
    }
    if (!cardOrderWritable() || busy() || draggingCardId() || draggingRowId()) return;
    if (event.altKey !== true) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault?.();
      const current = orderedCards().map((entry) => entry.cardId);
      writeCardOrder(
        keyboardMovedCardOrder(current, card.cardId, event.key === "ArrowUp" ? -1 : 1),
        card.cardId,
      );
      // Solid applies keyed DOM moves after the event batch; restore focus afterward.
      queueMicrotask(() => cardNodes.get(card.cardId)?.grip?.focus({ preventScroll: true }));
    }
  }

  /** Row order is saved per card; every other card keeps provider emission order. */
  const [draggingRowId, setDraggingRowId] = createSignal<string | undefined>();
  const [provisionalRows, setProvisionalRows] = createSignal<
    { cardId: string; ids: string[] } | undefined
  >();
  const [rowOrderAnnouncement, setRowOrderAnnouncement] = createSignal("");
  const rowNodes = new Map<string, Partial<SortableCardNodes>>();
  let rowCardId: string | undefined;

  const rowOrderWritable = () => props.snapshot.writable.includes("dashboard.rowOrder");
  const rowOrderValues = () => rowOrderFromValue(valueForKey("dashboard.rowOrder"));

  const rowControls = (card: VisibilityCard) =>
    card.rows.map((row) => ({ rowId: row.id, aliases: row.aliases }));

  function baseRows(card: VisibilityCard): VisibilityRow[] {
    return orderRowsByPreference(
      card.rows,
      rowOrderValues()[card.cardId],
      (row) => row.id,
      rowControls(card),
    );
  }

  function displayRows(card: VisibilityCard): VisibilityRow[] {
    const provisional = provisionalRows();
    return orderRowsByPreference(
      card.rows,
      provisional?.cardId === card.cardId ? provisional.ids : rowOrderValues()[card.cardId],
      (row) => row.id,
      rowControls(card),
    );
  }

  function writeRowOrder(next: string[], card: VisibilityCard, movedId: string): void {
    const current = baseRows(card).map((row) => row.id);
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    edit("dashboard.rowOrder", { ...rowOrderValues(), [card.cardId]: [...next] });
    const moved = card.rows.find((row) => row.id === movedId);
    setRowOrderAnnouncement(
      `${moved?.label ?? "Row"} moved to position ${next.indexOf(movedId) + 1} of ${next.length}.`,
    );
  }

  const rowSorter = createCardSorter({
    ids: () => {
      const card = props.catalog.cards.find((entry) => entry.cardId === rowCardId);
      return card ? baseRows(card).map((row) => row.id) : [];
    },
    nodes: (id) => {
      const nodes = rowNodes.get(id);
      return nodes?.slot && nodes.card && nodes.grip
        ? { slot: nodes.slot, card: nodes.card, grip: nodes.grip }
        : undefined;
    },
    container: () => visibilityList,
    enabled: () => rowOrderWritable() && !busy() && draggingCardId() === undefined,
    preview: (ids) => setProvisionalRows(ids && rowCardId ? { cardId: rowCardId, ids } : undefined),
    active: (id) => {
      setDraggingRowId(id);
      if (id === undefined) rowCardId = undefined;
    },
    commit: (ids, movedId) => {
      const card = props.catalog.cards.find((entry) => entry.cardId === rowCardId);
      if (card) writeRowOrder(ids, card, movedId);
    },
  });
  onCleanup(() => rowSorter.dispose());
  createEffect(() => {
    displayCards();
    busy();
    rowSorter.cancel();
  });

  function registerRowNode<K extends keyof SortableCardNodes>(
    id: string,
    key: K,
    node: SortableCardNodes[K],
  ): void {
    const nodes = rowNodes.get(id) ?? {};
    nodes[key] = node;
    rowNodes.set(id, nodes);
  }

  function onRowGrabKey(event: KeyboardEvent, card: VisibilityCard, row: VisibilityRow): void {
    if (event.key === "Escape") {
      rowSorter.cancel();
      return;
    }
    if (!rowOrderWritable() || busy() || draggingRowId() || draggingCardId()) return;
    if (event.altKey !== true) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault?.();
      const current = baseRows(card).map((entry) => entry.id);
      writeRowOrder(
        keyboardMovedCardOrder(current, row.id, event.key === "ArrowUp" ? -1 : 1),
        card,
        row.id,
      );
      // Solid applies keyed DOM moves after the event batch; restore focus afterward.
      queueMicrotask(() => rowNodes.get(row.id)?.grip?.focus({ preventScroll: true }));
    }
  }

  /**
   * Every temporal-capable provider, whether or not an account was discovered.
   * Discovery only decides the default; a switch writes an explicit choice.
   */
  function renderTemporalSection(): JSX.Element {
    const providers = () => props.temporal?.providers ?? [];
    const overrides = () => temporalProviderOverrides();
    const shownFor = (provider: { providerId: string; discovered: boolean }): boolean => {
      const override = overrides()[provider.providerId];
      return typeof override === "boolean" ? override : provider.discovered;
    };
    const explicitCount = () =>
      providers().filter((provider) => Object.hasOwn(overrides(), provider.providerId)).length;
    return (
      <>
        <Show
          when={providers().length > 0}
          fallback={<p class="qg-inherited">No temporal pricing providers are available.</p>}
        >
          <div class="qg-temporal-settings">
            <For each={providers()}>
              {(provider) => {
                const shown = () => shownFor(provider);
                const label = temporalProviderLabel(provider);
                return (
                  <div class="qg-field qg-temporal-settings__row">
                    <div class="qg-field__text">
                      <span class="qg-field__label qg-temporal-settings__identity">
                        <ProviderLogo
                          providerId={provider.providerId}
                          class="qg-temporal-settings__logo"
                        />
                        <span>{label}</span>
                        <TemporalInfoButton status={provider} />
                      </span>
                      <Show when={!provider.discovered}>
                        <span class="qg-field__meta">
                          <span class="qg-inherited">No account discovered.</span>
                        </span>
                      </Show>
                    </div>
                    <div class="qg-field__control">
                      <Switch
                        appearance="compact"
                        hideLabel
                        checked={shown()}
                        disabled={!temporalWritable() || busy()}
                        onChange={() => toggleTemporalProvider(provider.providerId, shown())}
                      >
                        Show peak and off-peak pricing for {label} on Quota
                      </Switch>
                      <span class="qg-inherited" aria-hidden="true">
                        {shown() ? "On" : "Off"}
                      </span>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
        <Show when={providers().length > 0}>
          <output class="qg-inherited" aria-live="polite">
            {explicitCount() > 0
              ? `${explicitCount()} manual ${explicitCount() === 1 ? "choice" : "choices"}; the rest follow discovered accounts.`
              : "Defaults follow discovered accounts."}
          </output>
        </Show>
      </>
    );
  }

  /** One card per Quota card, with the same identity hierarchy and its own rows. */
  function renderVisibilitySection(): JSX.Element {
    return (
      <>
        <fieldset
          ref={visibilityList}
          class="qg-vis-list"
          data-sorting={
            draggingCardId() !== undefined || draggingRowId() !== undefined ? "true" : undefined
          }
          aria-label="Card visibility"
          onPointerMove={(event) => {
            sorter.move(event);
            rowSorter.move(event);
          }}
          onPointerUp={(event) => {
            sorter.up(event);
            rowSorter.up(event);
          }}
          onPointerCancel={(event) => {
            sorter.lost(event);
            rowSorter.lost(event);
          }}
          onLostPointerCapture={(event) => {
            sorter.lost(event);
            rowSorter.lost(event);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              sorter.cancel();
              rowSorter.cancel();
            }
          }}
        >
          <Show
            when={displayCards().length > 0}
            fallback={
              <p class="qg-inherited">No provider accounts are available to configure yet.</p>
            }
          >
            <For each={displayCards()}>
              {(card) => {
                const inherited = () => inheritedHidden(card);
                const cardHidden = () => inherited() || hiddenCardIds().includes(card.cardId);
                const lifted = () => draggingCardId() === card.cardId;
                return (
                  <div
                    class="qg-vis-slot"
                    data-lifted={lifted() ? "true" : undefined}
                    ref={(node) => registerNode(card.cardId, "slot", node)}
                  >
                    <article
                      class="qg-vis-provider"
                      ref={(node) => registerNode(card.cardId, "card", node)}
                      aria-label={cardIdentityLabel(card)}
                      data-hidden={cardHidden() ? "true" : undefined}
                      data-dragging={lifted() ? "true" : undefined}
                    >
                      <header class="qg-vis-provider__head">
                        <button
                          type="button"
                          class="qg-vis-grip"
                          title="Drag to reorder; Alt plus arrow keys move it too"
                          ref={(node) => registerNode(card.cardId, "grip", node)}
                          aria-label={`Reorder ${cardIdentityLabel(card)}`}
                          disabled={!cardOrderWritable() || busy() || draggingRowId() !== undefined}
                          onPointerDown={(event) => sorter.down(card.cardId, event)}
                          onKeyDown={(event) => onCardGrabKey(event, card)}
                        >
                          <GripDotsIcon />
                        </button>
                        <div class="qg-vis-provider__identity">
                          <span class="qg-vis-provider__name">{card.providerLabel}</span>
                          <Show when={card.planLabel}>
                            {(plan) => <span class="qg-vis-provider__account">· {plan()}</span>}
                          </Show>
                          <Show when={card.accountLabel}>
                            {(account) => (
                              <Show when={accountLabelDisambiguates(card.providerLabel, account())}>
                                <span class="qg-vis-provider__account">
                                  · {visibilityAccountLabel(card.providerLabel, account())}
                                </span>
                              </Show>
                            )}
                          </Show>
                          {/* The credential's own origin tells two connections apart. */}
                          <Show when={card.accountSourceLabel}>
                            {(source) => <span class="qg-vis-provider__account">· {source()}</span>}
                          </Show>
                        </div>
                        <EyeToggle
                          variant="provider"
                          disabled={
                            !hiddenCardsWritable() ||
                            busy() ||
                            draggingCardId() !== undefined ||
                            draggingRowId() !== undefined
                          }
                          pressed={cardHidden()}
                          label={`${cardHidden() ? "Show" : "Hide"} ${cardIdentityLabel(card)}`}
                          title={cardHidden() ? "Show card" : "Hide card"}
                          onToggle={async () => toggleCardEye(card)}
                        />
                      </header>
                      <For each={displayRows(card)}>
                        {(row) => {
                          const rowHidden = () =>
                            effectiveHiddenRowIds(
                              card.rows.flatMap((entry) => [entry.id, ...(entry.aliases ?? [])]),
                              hiddenRowIds(),
                              rowControls(card),
                            ).has(row.id);
                          const rowLifted = () => draggingRowId() === row.id;
                          return (
                            <div
                              class="qg-vis-row-slot"
                              data-lifted={rowLifted() ? "true" : undefined}
                              ref={(node) => registerRowNode(row.id, "slot", node)}
                            >
                              <div
                                class="qg-vis-row"
                                data-dragging={rowLifted() ? "true" : undefined}
                                ref={(node) => registerRowNode(row.id, "card", node)}
                              >
                                <button
                                  type="button"
                                  class="qg-vis-grip qg-vis-row__grip"
                                  title="Drag to reorder; Alt plus arrow keys move it too"
                                  ref={(node) => registerRowNode(row.id, "grip", node)}
                                  aria-label={`Reorder ${row.label}`}
                                  disabled={
                                    !rowOrderWritable() || busy() || draggingCardId() !== undefined
                                  }
                                  onPointerDown={(event) => {
                                    rowCardId = card.cardId;
                                    rowSorter.down(row.id, event);
                                  }}
                                  onKeyDown={(event) => onRowGrabKey(event, card, row)}
                                >
                                  <GripDotsIcon />
                                </button>
                                <span class="qg-vis-row__label">
                                  <span class="qg-row__labelgroup">
                                    <span>{row.label}</span>
                                    <Show when={row.info}>
                                      {(info) => (
                                        <Tooltip
                                          value={info()}
                                          triggerTabIndex={0}
                                          appearance="large"
                                          contentClass="qg-row__tooltip"
                                        >
                                          <span class="sr-only">
                                            More information about {row.label}
                                          </span>
                                          <span class="qg-row__info" aria-hidden="true">
                                            <Icon name="info" size="small" />
                                          </span>
                                        </Tooltip>
                                      )}
                                    </Show>
                                  </span>
                                </span>
                                <EyeToggle
                                  variant="row"
                                  disabled={
                                    !hiddenRowsWritable() ||
                                    busy() ||
                                    draggingCardId() !== undefined ||
                                    draggingRowId() !== undefined
                                  }
                                  pressed={rowHidden()}
                                  label={`${rowHidden() ? "Show" : "Hide"} ${row.label}`}
                                  title={rowHidden() ? "Show" : "Hide"}
                                  onToggle={async () => toggleRowEye(card, row)}
                                />
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </article>
                  </div>
                );
              }}
            </For>
          </Show>
        </fieldset>
        <output class="qg-inherited" aria-live="polite">
          {cardOrderAnnouncement()}
        </output>
        <output class="qg-inherited" aria-live="polite">
          {rowOrderAnnouncement()}
        </output>
      </>
    );
  }

  /**
   * Imported history is removed here, beside its own switch, but it is not a
   * settings edit: a two-step confirm applies it immediately and reports the
   * outcome in place. A host that offers no delete seam renders nothing.
   */
  function renderImportedHistoryActions(): JSX.Element {
    const available = () => typeof props.client.deleteImportedHistory === "function";
    return (
      <Show when={available()}>
        <For each={IMPORTED_HISTORY_TARGETS}>
          {(target) => {
            const confirming = () => deleteConfirm() === target.harness;
            const deleting = () => deletingHarness() === target.harness;
            const outcome = () => deleteOutcomes()[target.harness];
            return (
              <div class="qg-field" data-usage-import-delete={target.harness}>
                <div class="qg-field__text">
                  <span class="qg-field__label">Imported {target.label} history</span>
                  <span class="qg-field__meta">
                    <Show
                      when={confirming()}
                      fallback={
                        <span>
                          Removes what was imported from local {target.label} transcripts. Quota
                          history this plugin observed itself is kept.
                        </span>
                      }
                    >
                      <span>
                        Delete the imported {target.label} history? This cannot be undone. If the{" "}
                        {target.label} import is still on, the next refresh imports it again.
                      </span>
                    </Show>
                  </span>
                  <Show when={outcome()}>
                    {(entry) => (
                      <span
                        class={entry().tone === "error" ? "qg-field__error" : "qg-inherited"}
                        role={entry().tone === "error" ? "alert" : "status"}
                      >
                        {entry().message}
                      </span>
                    )}
                  </Show>
                </div>
                <div class="qg-field__control">
                  <Show
                    when={confirming()}
                    fallback={
                      <Button
                        variant="danger"
                        size="small"
                        disabled={deletingHarness() !== undefined}
                        aria-label={`Delete imported ${target.label} history`}
                        onClick={() => {
                          setDeleteOutcome(target.harness, undefined);
                          setDeleteConfirm(target.harness);
                        }}
                      >
                        Delete…
                      </Button>
                    }
                  >
                    <Button
                      variant="danger"
                      size="small"
                      disabled={deletingHarness() !== undefined}
                      aria-label={`Confirm deleting imported ${target.label} history`}
                      onClick={() => void deleteImportedHistory(target.harness)}
                    >
                      {deleting() ? "Deleting…" : "Delete"}
                    </Button>
                    <Button
                      variant="ghost-muted"
                      size="small"
                      disabled={deletingHarness() !== undefined}
                      aria-label={`Cancel deleting imported ${target.label} history`}
                      onClick={() => setDeleteConfirm(undefined)}
                    >
                      Cancel
                    </Button>
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
      </Show>
    );
  }

  function renderControl(field: SettingsField): JSX.Element {
    const value = () => fieldValue(field);
    const writable = () =>
      field.control !== "readonly" && props.snapshot.writable.includes(field.key);

    switch (field.control) {
      case "switch": {
        const switchValue = () => (field.clearable ? value() === "runway" : value() === true);
        return (
          <>
            <Switch
              appearance="compact"
              hideLabel
              checked={switchValue()}
              disabled={!writable() || busy()}
              onChange={(checked) => {
                edit(field.key, field.clearable ? (checked ? "runway" : null) : checked);
              }}
            >
              {field.label}
            </Switch>
            <span class="qg-inherited" aria-hidden="true">
              {switchValue() ? "On" : "Off"}
            </span>
          </>
        );
      }
      case "select":
        return (
          <select
            class="qg-input"
            aria-label={field.label}
            disabled={!writable()}
            value={
              typeof value() === "string"
                ? (value() as string)
                : field.key === "percentLabelStyle"
                  ? "full"
                  : ""
            }
            onChange={(event) => edit(field.key, event.currentTarget.value)}
          >
            <For each={field.options ?? []}>
              {(option) => <option value={option.value}>{option.label}</option>}
            </For>
          </select>
        );
      case "number":
      case "integer":
        return (
          <>
            <TextInput
              class="qg-input"
              aria-label={field.label}
              numeric
              invalid={errorFor(field.key) !== undefined}
              disabled={!writable()}
              value={value() === undefined || value() === null ? "" : String(value())}
              onInput={(event) =>
                edit(
                  field.key,
                  field.control === "number"
                    ? parseNumberInput(event.currentTarget.value)
                    : parseIntegerInput(event.currentTarget.value),
                )
              }
            />
            <Show when={field.clearable}>
              <Button
                variant="ghost-muted"
                size="small"
                disabled={!writable()}
                onClick={() => edit(field.key, null)}
              >
                Clear
              </Button>
            </Show>
          </>
        );
      case "providers": {
        const selection = () => providerSelection(value());
        return (
          <>
            <SegmentedControl
              aria-label="Provider selection"
              value={selection().mode}
              disabled={!writable() || busy()}
              onChange={(mode) => {
                if (mode === "auto") edit(field.key, "auto");
                if (mode === "manual") edit(field.key, parseProviderIds(providerText()));
              }}
            >
              <SegmentedControlItem value="auto">Automatic</SegmentedControlItem>
              <SegmentedControlItem value="manual">Manual</SegmentedControlItem>
            </SegmentedControl>
            <Show when={selection().mode === "manual"}>
              <TextInput
                class="qg-input"
                disabled={!writable()}
                placeholder="provider ids, comma separated"
                value={providerText()}
                onInput={(event) => {
                  setProviderText(event.currentTarget.value);
                  edit(field.key, parseProviderIds(event.currentTarget.value));
                }}
              />
              <Show when={selection().ids.length === 0}>
                <span class="qg-inherited">An empty list enables no provider.</span>
              </Show>
            </Show>
          </>
        );
      }
      case "windows": {
        const selected = () => windowSelection(value());
        return (
          <For each={OPENCODE_GO_WINDOWS}>
            {(window) => (
              <label class="qg-checkbox-option">
                <input
                  type="checkbox"
                  checked={selected().includes(window)}
                  disabled={!writable()}
                  onChange={(event) => {
                    const next = event.currentTarget.checked
                      ? [...selected(), window]
                      : selected().filter((entry) => entry !== window);
                    edit(
                      field.key,
                      OPENCODE_GO_WINDOWS.filter((entry) => next.includes(entry)),
                    );
                  }}
                />
                <span>{window}</span>
              </label>
            )}
          </For>
        );
      }
      default:
        return <span class="qg-inherited">{String(value() ?? "—")}</span>;
    }
  }

  /** Native alerts are edited as one canonical policy, not the legacy scalar keys. */
  function renderQuotaAlertSection(): JSX.Element | undefined {
    if (nativeAlertFields().length === 0) return undefined;
    const key = "nativeQuotaNotifications";
    type QuotaResetWindow = "fiveHour" | "hourly" | "daily" | "weekly" | "monthly" | "yearly";
    type NativeQuotaNotificationPolicy = {
      enabled: boolean;
      modelChangeToastEnabled: boolean;
      low: { enabled: boolean; thresholdRemainingPercent: number };
      exhausted: { enabled: boolean };
      reset: { enabled: boolean; windows: QuotaResetWindow[] };
      providerError: { enabled: boolean };
      duplicateCooldownMinutes: number;
    };
    if (!valueForKey(key)) return undefined;
    const policy = () => valueForKey(key) as unknown as NativeQuotaNotificationPolicy;
    const numericErrors = () => nativeQuotaPolicyNumericErrors(valueForKey(key));
    const update = (next: NativeQuotaNotificationPolicy) => edit(key, next as unknown as JsonValue);
    const disabled = () => busy() || !policy().enabled;
    const windows: readonly { value: QuotaResetWindow; label: string }[] = [
      { value: "fiveHour", label: "5 hour" },
      { value: "hourly", label: "Hourly" },
      { value: "daily", label: "Daily" },
      { value: "weekly", label: "Weekly" },
      { value: "monthly", label: "Monthly" },
      { value: "yearly", label: "Yearly" },
    ];
    const row = (
      label: string,
      checked: () => boolean,
      onChange: (checked: boolean) => void,
      isDisabled: () => boolean,
      help?: string,
    ) => (
      <div class="qg-field">
        <div class="qg-field__text">
          <span class="qg-field__label">{label}</span>
          <Show when={help}>
            <span class="qg-field__meta">{help}</span>
          </Show>
        </div>
        <div class="qg-field__control">
          <Switch
            appearance="compact"
            hideLabel
            checked={checked()}
            disabled={isDisabled()}
            onChange={onChange}
          >
            {label}
          </Switch>
          <span class="qg-inherited" aria-hidden="true">
            {checked() ? "On" : "Off"}
          </span>
        </div>
      </div>
    );
    return (
      <section class="qg-group" aria-labelledby="qg-settings-alerts">
        <h2 class="qg-group__title" id="qg-settings-alerts">
          Quota alerts
        </h2>
        <p class="qg-group__note">
          Choose which desktop alerts to receive and how often they can repeat.
        </p>
        {row(
          "Quota alerts",
          () => policy().enabled,
          (enabled) => update({ ...policy(), enabled }),
          busy,
        )}
        {row(
          "Model-change toast",
          () => policy().modelChangeToastEnabled,
          (enabled) => update({ ...policy(), modelChangeToastEnabled: enabled }),
          busy,
          "Show a toast in focused windows when the selected model differs from the last observed cache route. This does not affect background notifications or the quota-alert master switch.",
        )}
        {row(
          "Low quota",
          () => policy().low.enabled,
          (enabled) => update({ ...policy(), low: { ...policy().low, enabled } }),
          disabled,
        )}
        <div class="qg-field">
          <div class="qg-field__text">
            <span class="qg-field__label">Low quota threshold</span>
            <span class="qg-field__meta">Alert when remaining quota falls to this percentage.</span>
            <Show when={numericErrors().threshold}>
              {(message) => (
                <span class="qg-field__error" id="qg-alert-threshold-error">
                  {message()}
                </span>
              )}
            </Show>
          </div>
          <div class="qg-field__control">
            <TextInput
              class="qg-input"
              aria-label="Low quota threshold"
              numeric
              invalid={numericErrors().threshold !== undefined}
              aria-describedby={numericErrors().threshold ? "qg-alert-threshold-error" : undefined}
              disabled={disabled() || !policy().low.enabled}
              value={thresholdText() ?? String(policy().low.thresholdRemainingPercent)}
              onInput={(event) => {
                setThresholdText(event.currentTarget.value);
                update({
                  ...policy(),
                  low: {
                    ...policy().low,
                    thresholdRemainingPercent: (parseIntegerInput(event.currentTarget.value) ??
                      Number.NaN) as number,
                  },
                });
              }}
            />
            <span class="qg-inherited">% remaining</span>
          </div>
        </div>
        {row(
          "Quota exhausted",
          () => policy().exhausted.enabled,
          (enabled) => update({ ...policy(), exhausted: { enabled } }),
          disabled,
        )}
        {row(
          "Quota reset",
          () => policy().reset.enabled,
          (enabled) => update({ ...policy(), reset: { ...policy().reset, enabled } }),
          disabled,
        )}
        <div class="qg-field">
          <div class="qg-field__text">
            <span class="qg-field__label">Reset windows</span>
            <span class="qg-field__meta">Choose which quota windows can send reset alerts.</span>
          </div>
          <div class="qg-field__control">
            <For each={windows}>
              {(window) => (
                <label class="qg-checkbox-option">
                  <input
                    type="checkbox"
                    checked={policy().reset.windows.includes(window.value)}
                    disabled={disabled() || !policy().reset.enabled}
                    onChange={(event) =>
                      update({
                        ...policy(),
                        reset: {
                          ...policy().reset,
                          windows: windows
                            .filter((item) =>
                              item.value === window.value
                                ? event.currentTarget.checked
                                : policy().reset.windows.includes(item.value),
                            )
                            .map((item) => item.value),
                        },
                      })
                    }
                  />
                  <span>{window.label}</span>
                </label>
              )}
            </For>
          </div>
        </div>
        {row(
          "Provider / API failures",
          () => policy().providerError.enabled,
          (enabled) => update({ ...policy(), providerError: { enabled } }),
          disabled,
        )}
        <div class="qg-field">
          <div class="qg-field__text">
            <span class="qg-field__label">Duplicate alert cooldown</span>
            <span class="qg-field__meta">
              Minutes before the same alert can repeat. 0 allows immediate repeats.
            </span>
            <Show when={numericErrors().cooldown}>
              {(message) => (
                <span class="qg-field__error" id="qg-alert-cooldown-error">
                  {message()}
                </span>
              )}
            </Show>
            <Show when={sourceNote(key)}>
              {(note) => <span class="qg-inherited">{note()}</span>}
            </Show>
          </div>
          <div class="qg-field__control">
            <TextInput
              class="qg-input"
              aria-label="Duplicate alert cooldown"
              numeric
              invalid={numericErrors().cooldown !== undefined}
              aria-describedby={numericErrors().cooldown ? "qg-alert-cooldown-error" : undefined}
              disabled={disabled()}
              value={cooldownText() ?? String(policy().duplicateCooldownMinutes)}
              onInput={(event) => {
                setCooldownText(event.currentTarget.value);
                update({
                  ...policy(),
                  duplicateCooldownMinutes: (parseIntegerInput(event.currentTarget.value) ??
                    Number.NaN) as number,
                });
              }}
            />
            <span class="qg-inherited">minutes</span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div class="qg-settings">
      <div class="qg-form qg-settings__scroll">
        <header class="qg-section__head">
          <h1 class="qg-page-title">Settings</h1>
          <span class="qg-section__meta">Display, visibility and preferences</span>
        </header>
        <p class="qg-group__note">
          Changes on this page are saved to the global GUI config file. Legacy settings are
          import-only; workspace settings are never live overrides. Meaningful legacy sources are
          noted in the import section.
        </p>
        <Show when={props.snapshot.import.available}>
          <section class="qg-group" aria-labelledby="qg-settings-import">
            <h2 class="qg-group__title" id="qg-settings-import">
              Legacy OpenCode Quota settings detected
            </h2>
            <p class="qg-group__note">
              Preview eligible settings before copying them into global defaults. Source files
              remain untouched.
            </p>
            <Show when={props.snapshot.import.issues.length > 0}>
              <ul class="qg-note-list">
                <For each={props.snapshot.import.issues}>
                  {(issue) => (
                    <li>
                      {issue.key}: {issue.message}
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="qg-field__control">
              <Button
                variant="outline"
                size="small"
                disabled={!props.snapshot.import.available || busy()}
                onClick={() => void previewImport()}
              >
                Preview migration
              </Button>
              <Show when={preview()}>
                {(current) => (
                  <>
                    <span class="qg-inherited">from {current().from}</span>
                    <Button
                      variant="contrast"
                      size="small"
                      disabled={busy()}
                      onClick={() => void applyImport()}
                    >
                      Apply {current().keys.length} keys
                    </Button>
                  </>
                )}
              </Show>
            </div>
            <Show when={previewError()}>
              {(message) => <p class="qg-field__error">{message()}</p>}
            </Show>
            <Show when={preview()}>
              {(current) => (
                <ul class="qg-note-list">
                  <For each={current().keys}>
                    {(key) => (
                      <li>
                        {key.key} → {JSON.stringify(key.value)}
                      </li>
                    )}
                  </For>
                </ul>
              )}
            </Show>
          </section>
        </Show>

        <For each={SETTINGS_GROUPS}>
          {(group) => (
            <Show
              when={
                editableFields().some((field) => field.group === group.id) ||
                (group.id === "temporal" && props.temporal !== undefined)
              }
            >
              <section class="qg-group" aria-labelledby={`qg-settings-${group.id}`}>
                <h2 class="qg-group__title" id={`qg-settings-${group.id}`}>
                  {group.title}
                </h2>
                <Show when={group.note}>{(note) => <p class="qg-group__note">{note()}</p>}</Show>
                <Show
                  when={group.id === "visibility"}
                  fallback={
                    <Show
                      when={group.id === "temporal"}
                      fallback={
                        <>
                          <For each={editableFields().filter((field) => field.group === group.id)}>
                            {(field) => (
                              <div
                                class="qg-field"
                                data-invalid={errorFor(field.key) ? "true" : undefined}
                              >
                                <div class="qg-field__text">
                                  <span class="qg-field__label">{field.label}</span>
                                  <span class="qg-field__meta">
                                    <Show when={field.help}>{(help) => <span>{help()}</span>}</Show>
                                    <Show when={field.key === "autoResumeOnQuotaRecovery"}>
                                      <AutoResumeProviderLogos />
                                    </Show>
                                    <Show when={sourceNote(field.key)}>
                                      {(note) => <span>{note()}</span>}
                                    </Show>
                                  </span>
                                  <Show when={errorFor(field.key)}>
                                    {(message) => <span class="qg-field__error">{message()}</span>}
                                  </Show>
                                </div>
                                <div class="qg-field__control">{renderControl(field)}</div>
                              </div>
                            )}
                          </For>
                          {group.id === "usage-import" ? renderImportedHistoryActions() : undefined}
                        </>
                      }
                    >
                      {renderTemporalSection()}
                    </Show>
                  }
                >
                  {renderVisibilitySection()}
                </Show>
              </section>
            </Show>
          )}
        </For>

        <Show when={props.nativeQuotaAlerts}>{renderQuotaAlertSection()}</Show>

        <section class="qg-group" aria-labelledby="qg-settings-dashboard">
          <h2 class="qg-group__title" id="qg-settings-dashboard">
            Dashboard
          </h2>
          <Show when={props.webDashboardToggle ? webDashboardField() : undefined}>
            {(field) => (
              <div class="qg-field">
                <div class="qg-field__text">
                  <span class="qg-field__label">{field().label}</span>
                  <span class="qg-field__meta">
                    <Show when={field().help}>{(help) => <span>{help()}</span>}</Show>
                    <Show when={sourceNote(field().key)}>{(note) => <span>{note()}</span>}</Show>
                  </span>
                </div>
                <div class="qg-field__control">{renderControl(field())}</div>
              </div>
            )}
          </Show>
          <div class="qg-field">
            <div class="qg-field__text">
              <span class="qg-field__label">Address</span>
              <span class="qg-field__meta">
                <span>
                  Bound to loopback only; the dashboard is not reachable from other machines.
                </span>
              </span>
            </div>
            <div class="qg-field__control">
              <TextInput
                class="qg-input"
                aria-label="Dashboard address"
                readOnly
                value={props.snapshot.dashboard.url}
              />
            </div>
          </div>
          <div class="qg-field">
            <div class="qg-field__text">
              <span class="qg-field__label">Settings file</span>
              <span class="qg-field__meta" id="qg-settings-file-help">
                Open in the default application. Unsaved changes are not included.
              </span>
              <Show when={openFileError()}>
                {(message) => (
                  <p class="qg-field__error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
            </div>
            <div class="qg-field__control">
              <Button
                class="qg-settings-file"
                variant="ghost-muted"
                size="small"
                aria-label={`Open settings file: ${props.snapshot.pathLabel}`}
                aria-describedby="qg-settings-file-help"
                aria-busy={openingFile()}
                disabled={openingFile()}
                onClick={() => void openSettingsFile()}
              >
                {props.snapshot.pathLabel}
              </Button>
              <span class="qg-badge">revision {props.snapshot.revision.slice(0, 8)}</span>
            </div>
          </div>
          <Show when={props.snapshot.issues.length > 0}>
            <div class="qg-field">
              <div class="qg-field__text">
                <span class="qg-field__label">Reported issues</span>
              </div>
              <div class="qg-field__control">
                <ul class="qg-note-list">
                  <For each={props.snapshot.issues}>
                    {(issue) => (
                      <li>
                        {issue.label}: {issue.message} ({issue.key})
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </div>
          </Show>
        </section>

        <BuildAbout>{props.aboutAction}</BuildAbout>
      </div>
      <div class="qg-savebar">
        <span class="qg-savebar__status" aria-live="polite">
          <Show when={dirty().length > 0} fallback={<span>No unsaved changes.</span>}>
            <span>{dirty().length} unsaved change(s)</span>
          </Show>
          <Show when={draft().conflict}>
            <span> · settings changed elsewhere — your edits are kept</span>
          </Show>
        </span>
        <Show when={saveError()}>
          {(message) => (
            <span class="qg-field__error" role="alert">
              {message()}
            </span>
          )}
        </Show>
        <div class="qg-field__control">
          <Button
            variant="ghost-muted"
            size="small"
            disabled={dirty().length === 0 || busy() || draggingCardId() !== undefined}
            onClick={discard}
          >
            Discard
          </Button>
          <Button
            variant="contrast"
            size="small"
            disabled={
              dirty().length === 0 ||
              errors().length > 0 ||
              busy() ||
              draggingCardId() !== undefined
            }
            onClick={() => void save()}
          >
            {saving() ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
