/**
 * The plugin RPC definitions. `QuotaRpc` is a legacy terminal-client contract
 * retained for compatibility, but is not registered by the GUI-only server
 * plugin. `DashboardRpc` is the typed dashboard contract the
 * server plugin registers for native clients. Imports from `@opencode/*` stay
 * type-only, so loading this file loads no OpenCode package.
 */
import type { Rpc } from "@opencode/plugin/rpc";
import { isAnalyticsGroupQuery } from "./contracts/analytics-entity.js";
import {
  type DashboardRpcCacheObserverEvent,
  isDashboardRpcCacheObserverEvent,
  isDashboardRpcCacheObserverHistoryOutput,
  isValidResourceId,
} from "./contracts/cache-observer.js";
import {
  type AnalyticsGroupQuery,
  type AnalyticsRefreshInput,
  DASHBOARD_CONTRACT_VERSION,
  DASHBOARD_RPC_ID,
  type DashboardEventTopic,
  type DashboardHealth,
  type JsonValue,
} from "./contracts/dashboard.js";
import {
  isAnalyticsGroupSnapshot,
  isAnalyticsRefreshStatus,
  isDashboardHealth,
  isDashboardServerFacts,
  isDeleteImportedHistoryResult,
  isHomeSnapshot,
  isImportPreview,
  isJsonValue,
  isProjectSnapshot,
  isQuotaSnapshot,
  isSessionSnapshot,
  isSettingsSnapshot,
  isSettingsWriteResult,
  isUsageActivitySnapshot,
  isUsageSnapshot,
} from "./contracts/dto-guards.js";
import { isEmbedDocumentPayload } from "./contracts/embed-document.js";
import { type EmbedReadPackedOutput, isEmbedReadPackedOutput } from "./contracts/embed-read.js";
import { hasControlCharacters, hasExactKeys, hasOnlyKeys } from "./contracts/guards.js";
import { isRangeKey, type RangeKey } from "./contracts/ranges.js";
import {
  isUsageImportHarness,
  isUsageRangeKey,
  type UsageImportHarness,
  type UsageQuery,
} from "./contracts/usage.js";
import {
  isQuotaDialogCommand,
  type QuotaDialogCommandId,
  type QuotaDialogCommandOutputResult,
} from "./lib/quota-dialog-command-specs.js";

/**
 * The cache observation's DTO and guards live in the contract layer, where a
 * window that cannot load this file's library dependency can still reach them.
 * Re-exported so this module stays the one place a caller reads the contract.
 */
export {
  type DashboardRpcCacheObserverEvent,
  type DashboardRpcCacheObserverEventData,
  type DashboardRpcCacheObserverHistoryInvocation,
  type DashboardRpcCacheObserverHistoryOutput,
  isDashboardRpcCacheObserverEvent,
  isDashboardRpcCacheObserverEventData,
  isDashboardRpcCacheObserverHistoryOutput,
} from "./contracts/cache-observer.js";

export const QUOTA_RPC_ID = "opencode-quota-gui";

export type QuotaRpcSurfaceInput = {
  surface: "sidebar" | "idle" | "compacted" | "question";
  sessionID: string;
};
export type QuotaRpcSurfaceOutput = {
  quota: {
    message: string;
    duration: number;
    activeProviderCount: number;
    resetNotification?: string;
  } | null;
};
export type QuotaRpcFooterInput = { surface: "prompt" | "home"; sessionID?: string };
export type QuotaRpcFooterOutput = { lines: string[] };
export type QuotaRpcWriteExportInput = Record<string, never>;
export type QuotaRpcWriteExportOutput = { written: boolean };
export type QuotaRpcCommandInput = {
  command: QuotaDialogCommandId;
  arguments?: string;
  sessionID?: string;
};
export type QuotaRpcCommandOutput = QuotaDialogCommandOutputResult;

type StandardValueSchema = Extract<Rpc.PortableValueSchema, { "~standard": unknown }>;
type QuotaRpcSchema<T> = StandardValueSchema & { "~standard": { types?: { input: T; output: T } } };
type ObjectEventSchema<T extends Record<string, unknown>> = {
  "~standard": {
    version: 1;
    vendor: string;
    validate: (value: unknown) => { value: T } | { issues: ReadonlyArray<{ message: string }> };
    types?: { input: T; output: T };
  };
};

/**
 * A Standard Schema that runs `check` and passes the value through unchanged. OpenCode
 * validates every input and output with it. `types` only carries T for TypeScript.
 */
function schema<T>(
  check: (value: unknown) => string | null,
  normalize?: (value: unknown) => T,
): QuotaRpcSchema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: "opencode-quota-gui",
      validate: (value) => {
        const issue = check(value);
        if (issue) return { issues: [{ message: issue }] };
        // SAFETY: `check` accepts only values whose shape was validated for T (or
        // `normalize` builds a fresh T from the accepted empty input).
        return { value: normalize ? normalize(value) : (value as T) };
      },
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * RPC events require their Standard Schema output to be an object, not the
 * unconstrained output used by method schemas.
 */
function eventSchema<T extends Record<string, unknown>>(
  check: (value: unknown) => string | null,
): ObjectEventSchema<T> {
  // SAFETY: both schema kinds build the same Standard Schema from the same
  // `check`; only the TypeScript-only `types` field differs, and the value an
  // event's check accepts is the object that check validated for T.
  return schema<T>(check) as ObjectEventSchema<T>;
}

function checkOutput(value: unknown): string | null {
  return isObject(value) ? null : "output must be an object";
}

/** Concrete DTO output validation; the message is deliberately fixed. */
function output<T>(isDto: (value: unknown) => value is T): QuotaRpcSchema<T> {
  return schema<T>((value) =>
    isDto(value) ? null : "output does not match the dashboard contract",
  );
}

function checkOptionalString(input: Record<string, unknown>, field: string): string | null {
  return input[field] === undefined || typeof input[field] === "string"
    ? null
    : `${field} must be a string`;
}

const SURFACES = ["sidebar", "idle", "compacted", "question"];
const FOOTER_SURFACES = ["prompt", "home"];

export const QuotaRpc = {
  id: QUOTA_RPC_ID,
  events: {},
  methods: {
    surface: {
      input: schema<QuotaRpcSurfaceInput>((value) => {
        if (!isObject(value)) return "input must be an object";
        if (typeof value.surface !== "string" || !SURFACES.includes(value.surface)) {
          return `surface must be one of ${SURFACES.join(", ")}`;
        }
        if (typeof value.sessionID !== "string") return "sessionID must be a string";
        return null;
      }),
      output: schema<QuotaRpcSurfaceOutput>(checkOutput),
    },
    footer: {
      input: schema<QuotaRpcFooterInput>((value) => {
        if (!isObject(value)) return "input must be an object";
        if (typeof value.surface !== "string" || !FOOTER_SURFACES.includes(value.surface)) {
          return `surface must be one of ${FOOTER_SURFACES.join(", ")}`;
        }
        return checkOptionalString(value, "sessionID");
      }),
      output: schema<QuotaRpcFooterOutput>(checkOutput),
    },
    writeExport: {
      input: schema<QuotaRpcWriteExportInput>((value) =>
        isObject(value) ? null : "input must be an object",
      ),
      output: schema<QuotaRpcWriteExportOutput>(checkOutput),
    },
    command: {
      input: schema<QuotaRpcCommandInput>((value) => {
        if (!isObject(value)) return "input must be an object";
        if (typeof value.command !== "string" || !isQuotaDialogCommand(value.command)) {
          return "command must be a quota command id";
        }
        return checkOptionalString(value, "arguments") ?? checkOptionalString(value, "sessionID");
      }),
      output: schema<QuotaRpcCommandOutput>(checkOutput),
    },
  },
} satisfies Rpc.PortableDefinition;

/** Re-exported from the contract: the definition id is the same for both halves. */
export { DASHBOARD_RPC_ID };

export type DashboardRpcViewScope = "quota" | "analytics";
export type DashboardRpcNoInput = Record<string, never>;
export type DashboardRpcSaveSettingsInput = {
  patch: Record<string, JsonValue>;
  expectedRevision: string;
};
export type DashboardRpcSaveVisibilityInput = {
  hiddenCards: string[];
  hiddenRows: string[];
  expectedRevision: string;
};
export type DashboardRpcImportApplyInput = { expectedRevision: string };
export type DashboardRpcDeleteImportedHistoryInput = { harness: UsageImportHarness };
export type DashboardRpcWatchInput = {
  scope: DashboardRpcViewScope;
  /** Optional for older callers; Native uses it to correlate the source cutover snapshot. */
  attemptNonce?: string;
  /**
   * Lease the viewer instead of holding the request open.
   *
   * The server keeps the scoped viewer for a fixed lease and answers at once;
   * the caller renews before it ends. Without it the call holds until aborted,
   * which is what older clients expect.
   */
  lease?: true;
};
export type DashboardRpcWatchOutput = { active: boolean };
export type DashboardRpcOpenSettingsOutput = { opened: true };
export type DashboardRpcEventData = {
  topic: DashboardEventTopic | "cache.observer";
  at: number;
  scope?: "visibility" | "usage-history";
  cacheObserverEvent?: DashboardRpcCacheObserverEvent;
};
export type DashboardRpcQuotaNotificationKind = "low" | "exhausted" | "reset" | "provider-error";
/**
 * Safe quota notification payload. The host writes the wording; no raw provider
 * message, label, path or credential is ever carried.
 */
export type DashboardRpcQuotaNotificationData = {
  id: string;
  kind: DashboardRpcQuotaNotificationKind;
  title: string;
  description?: string;
};
export type DashboardRpcErrorDetails = {
  key?: string;
  reason?: string;
};
/**
 * One relayed read: an allowlisted method and the input that method declares.
 *
 * `method` is checked against the shared allowlist and `input` against the
 * named method's own schema by the server handler; this schema only fixes the
 * envelope, so the page cannot send anything else alongside them.
 */
export type DashboardRpcEmbedReadInput = { method: string; input?: unknown };

const NO_INPUT = schema<DashboardRpcNoInput>(
  (value) =>
    value === undefined || (isObject(value) && Object.keys(value).length === 0)
      ? null
      : "input must be an empty object",
  () => ({}),
);

const ERROR_DETAILS = schema<DashboardRpcErrorDetails>((value) => {
  if (!isObject(value)) return "error details must be an object";
  if (!hasOnlyKeys(value, ["key", "reason"])) {
    return "error details may contain only key and reason";
  }
  return checkOptionalString(value, "key") ?? checkOptionalString(value, "reason");
});

/**
 * One explicit error vocabulary for every dashboard method. Any raw failure is
 * mapped to one of these codes by the server handler; messages are fixed
 * generics and details only carry an allowlisted setting key/reason.
 */
const DASHBOARD_RPC_ERRORS = {
  "bad-request": ERROR_DETAILS,
  "config-read-error": ERROR_DETAILS,
  "config-changed": ERROR_DETAILS,
  "config-target-error": ERROR_DETAILS,
  "config-write-error": ERROR_DETAILS,
  "unknown-setting": ERROR_DETAILS,
  "invalid-setting": ERROR_DETAILS,
  "project-not-found": ERROR_DETAILS,
  "session-not-found": ERROR_DETAILS,
  internal: ERROR_DETAILS,
} as const;

export type DashboardRpcErrorCode = keyof typeof DASHBOARD_RPC_ERRORS;
export type DashboardRpcMethod = (typeof DashboardRpc.methods)[keyof typeof DashboardRpc.methods];

/** Bounded single-line text for a user-facing notification event. */
function isSafeNotificationText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasControlCharacters(value)
  );
}

const QUOTA_NOTIFICATION_KINDS: readonly DashboardRpcQuotaNotificationKind[] = [
  "low",
  "exhausted",
  "reset",
  "provider-error",
];

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function checkRange(value: Record<string, unknown>): string | null {
  return isRangeKey(value.range) ? null : "range must be one of 24h, 7d, 30d, lifetime";
}

/** Both Usage reads take exactly one range and nothing else. */
function usageQuerySchema(): QuotaRpcSchema<UsageQuery> {
  return schema<UsageQuery>((value) => {
    if (!isObject(value) || !hasExactKeys(value, ["range"])) {
      return "input must contain only range";
    }
    return isUsageRangeKey(value.range)
      ? null
      : "range must be one of current, 24h, 7d, 30d, lifetime";
  });
}

/** Every session-scoped read takes exactly one session resource id. */
const SESSION_ID_INPUT = schema<{ sessionId: string }>((value) => {
  if (!isObject(value) || !hasExactKeys(value, ["sessionId"])) {
    return "input must contain only sessionId";
  }
  return typeof value.sessionId === "string" && isValidResourceId(value.sessionId)
    ? null
    : "sessionId must be a non-empty resource id";
});

/**
 * The explicit typed dashboard RPC. Methods map to a dashboard data-source or
 * user settings-store operation (plus `watch`); there is no generic dispatch.
 */
export const DashboardRpc = {
  id: DASHBOARD_RPC_ID,
  events: {
    invalidated: {
      schema: eventSchema<DashboardRpcEventData>((value) => {
        if (!isObject(value)) return "event must be an object";
        if (!hasOnlyKeys(value, ["topic", "at", "scope", "cacheObserverEvent"])) {
          return "event must contain only topic, at, scope and cacheObserverEvent";
        }
        if (!Number.isFinite(value.at)) return "at must be a finite number";
        if (value.topic === "cache.observer") {
          if (value.scope !== undefined) return "cache observer events cannot have a scope";
          return isDashboardRpcCacheObserverEvent(value.cacheObserverEvent)
            ? null
            : "cache.observer topic requires a valid cache observer payload";
        }
        if (
          value.topic !== "quota.changed" &&
          value.topic !== "sessions.changed" &&
          value.topic !== "settings.changed"
        ) {
          return "topic must be a dashboard event topic";
        }
        if (
          value.scope !== undefined &&
          value.scope !== "visibility" &&
          value.scope !== "usage-history"
        ) {
          return "scope must be visibility or usage-history";
        }
        if (value.cacheObserverEvent !== undefined) {
          return "cache observer payload requires the cache.observer topic";
        }
        return null;
      }),
    },
    quotaNotification: {
      schema: eventSchema<DashboardRpcQuotaNotificationData>((value) => {
        if (!isObject(value)) return "event must be an object";
        if (!hasOnlyKeys(value, ["id", "kind", "title", "description"])) {
          return "event must contain only id, kind, title and description";
        }
        if (!isSafeNotificationText(value.id, 256)) {
          return "id must be a safe non-empty string";
        }
        if (
          typeof value.kind !== "string" ||
          !(QUOTA_NOTIFICATION_KINDS as readonly string[]).includes(value.kind)
        ) {
          return "kind must be a quota notification kind";
        }
        if (!isSafeNotificationText(value.title, 200)) {
          return "title must be a safe non-empty string";
        }
        if (value.description !== undefined && !isSafeNotificationText(value.description, 1024)) {
          return "description must be a safe non-empty string when present";
        }
        return null;
      }),
    },
  },
  methods: {
    health: {
      input: NO_INPUT,
      output: output(isDashboardHealth),
      errors: DASHBOARD_RPC_ERRORS,
    },
    diagnostics: {
      input: NO_INPUT,
      output: output(isDashboardServerFacts),
      errors: DASHBOARD_RPC_ERRORS,
    },
    /**
     * The built embed page, for the window half to hand to
     * `Embeds.CreateAsync` (`opencode.d.ts:11269-11290`).
     *
     * Fixed and input-free on purpose: the file is this package's own build
     * output, never a caller's path, and the answer names the build that wrote
     * it so a window half from another build refuses it instead of drawing it
     * (`src/psychoscript/embed/host.ts`). The page never calls it — it is not in
     * the relay's allowlist — so this is a window-level method like
     * `diagnostics`.
     */
    embedDocument: {
      input: NO_INPUT,
      output: output(isEmbedDocumentPayload),
      errors: DASHBOARD_RPC_ERRORS,
    },
    quota: {
      input: schema<{ refresh?: boolean }>(
        (value) => {
          if (value === undefined) return null;
          if (!isObject(value) || !hasOnlyKeys(value, ["refresh"]))
            return "input must be an empty object";
          return value.refresh === undefined || typeof value.refresh === "boolean"
            ? null
            : "refresh must be boolean";
        },
        (value) => (value === undefined ? {} : (value as { refresh?: boolean })),
      ),
      output: output(isQuotaSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    usage: {
      input: usageQuerySchema(),
      output: output(isUsageSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    usageActivity: {
      input: usageQuerySchema(),
      output: output(isUsageActivitySnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    home: {
      input: schema<{ range: RangeKey; background?: boolean }>((value) => {
        if (
          !isObject(value) ||
          !hasOnlyKeys(value, ["range", "background"]) ||
          (value.background !== undefined && typeof value.background !== "boolean")
        ) {
          return "input must contain range and optional boolean background";
        }
        return checkRange(value);
      }),
      output: output(isHomeSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    groups: {
      input: schema<AnalyticsGroupQuery>((value) => {
        if (!isObject(value)) return "input must be an object";
        if (value.filter === undefined) {
          if (!hasExactKeys(value, ["range", "dimension"])) {
            return "input must contain only range and dimension";
          }
        } else if (!hasExactKeys(value, ["range", "dimension", "filter"])) {
          return "input must contain only range, dimension and filter";
        }
        return isAnalyticsGroupQuery(value) ? null : "input must be a grouped analytics query";
      }),
      output: output(isAnalyticsGroupSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    project: {
      input: schema<{ projectId: string; range: RangeKey }>((value) => {
        if (!isObject(value) || !hasExactKeys(value, ["projectId", "range"])) {
          return "input must contain only projectId and range";
        }
        if (typeof value.projectId !== "string" || !isValidResourceId(value.projectId)) {
          return "projectId must be a non-empty resource id";
        }
        return checkRange(value);
      }),
      output: output(isProjectSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    session: {
      input: SESSION_ID_INPUT,
      output: output(isSessionSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    /**
     * Starts or joins the server's one forced analytics sync, or reports how it
     * stands; it never waits for the sync. Additive: the browser never calls it.
     */
    analyticsRefresh: {
      input: schema<AnalyticsRefreshInput>((value) => {
        if (!isObject(value) || !hasOnlyKeys(value, ["range", "manual"])) {
          return "input must contain only range and manual";
        }
        if (value.manual !== undefined && typeof value.manual !== "boolean") {
          return "manual must be boolean";
        }
        return value.range === undefined ? null : checkRange(value);
      }),
      output: output(isAnalyticsRefreshStatus),
      errors: DASHBOARD_RPC_ERRORS,
    },
    /**
     * The one completed cache invocation a window may date an observation with:
     * at most one, and none when the session has no eligible request since its
     * last completed compaction. Additive: the 1.4.0 client never calls it.
     */
    cacheObserverHistory: {
      input: SESSION_ID_INPUT,
      output: output(isDashboardRpcCacheObserverHistoryOutput),
      errors: DASHBOARD_RPC_ERRORS,
    },
    settings: {
      input: NO_INPUT,
      output: output(isSettingsSnapshot),
      errors: DASHBOARD_RPC_ERRORS,
    },
    saveSettings: {
      input: schema<DashboardRpcSaveSettingsInput>((value) => {
        if (!isObject(value) || !hasExactKeys(value, ["patch", "expectedRevision"])) {
          return "input must contain only patch and expectedRevision";
        }
        if (!isObject(value.patch)) return "patch must be an object";
        if (typeof value.expectedRevision !== "string") return "expectedRevision must be a string";
        for (const [key, entry] of Object.entries(value.patch)) {
          if (key.length === 0 || !isJsonValue(entry)) {
            return "patch values must be JSON values";
          }
        }
        return null;
      }),
      output: output(isSettingsWriteResult),
      errors: DASHBOARD_RPC_ERRORS,
    },
    saveVisibility: {
      input: schema<DashboardRpcSaveVisibilityInput>((value) => {
        if (
          !isObject(value) ||
          !hasExactKeys(value, ["hiddenCards", "hiddenRows", "expectedRevision"])
        ) {
          return "input must contain only hiddenCards, hiddenRows and expectedRevision";
        }
        if (!isStringArray(value.hiddenCards)) return "hiddenCards must be a string array";
        if (!isStringArray(value.hiddenRows)) return "hiddenRows must be a string array";
        return typeof value.expectedRevision === "string"
          ? null
          : "expectedRevision must be a string";
      }),
      output: output(isSettingsWriteResult),
      errors: DASHBOARD_RPC_ERRORS,
    },
    importPreview: {
      input: NO_INPUT,
      output: output(isImportPreview),
      errors: DASHBOARD_RPC_ERRORS,
    },
    importApply: {
      input: schema<DashboardRpcImportApplyInput>((value) => {
        if (!isObject(value) || !hasExactKeys(value, ["expectedRevision"])) {
          return "input must contain only expectedRevision";
        }
        return typeof value.expectedRevision === "string"
          ? null
          : "expectedRevision must be a string";
      }),
      output: output(isSettingsWriteResult),
      errors: DASHBOARD_RPC_ERRORS,
    },
    openSettingsFile: {
      input: NO_INPUT,
      output: schema<DashboardRpcOpenSettingsOutput>((value) =>
        isObject(value) && value.opened === true ? null : "output must report opened",
      ),
      errors: DASHBOARD_RPC_ERRORS,
    },
    deleteImportedHistory: {
      input: schema<DashboardRpcDeleteImportedHistoryInput>((value) => {
        if (!isObject(value) || !hasExactKeys(value, ["harness"])) {
          return "input must contain only harness";
        }
        return isUsageImportHarness(value.harness) ? null : "harness must be claude-code or codex";
      }),
      output: output(isDeleteImportedHistoryResult),
      errors: DASHBOARD_RPC_ERRORS,
    },
    watch: {
      input: schema<DashboardRpcWatchInput>((value) => {
        if (!isObject(value) || !hasOnlyKeys(value, ["scope", "attemptNonce", "lease"])) {
          return "input must contain only scope, attemptNonce and lease";
        }
        if (value.scope !== "quota" && value.scope !== "analytics") {
          return "scope must be quota or analytics";
        }
        if (value.lease !== undefined && value.lease !== true) {
          return "lease must be true when given";
        }
        return value.attemptNonce === undefined ||
          (typeof value.attemptNonce === "string" && isValidResourceId(value.attemptNonce))
          ? null
          : "attemptNonce must be a non-empty safe string";
      }),
      output: schema<DashboardRpcWatchOutput>((value) =>
        isObject(value) && typeof value.active === "boolean" ? null : "output must report active",
      ),
      errors: DASHBOARD_RPC_ERRORS,
    },
    /**
     * One relayed read, packed for the embed: the inner method's output as
     * gzip-base64 text.
     *
     * The page's relay calls it with an allowlisted method and that method's
     * own input; the server validates both against the same definitions the
     * typed methods use. An undefined inner return stays undefined, exactly as
     * the typed method's answer would be.
     */
    embedRead: {
      input: schema<DashboardRpcEmbedReadInput>((value) => {
        if (!isObject(value) || !hasOnlyKeys(value, ["method", "input"])) {
          return "input must contain only method and input";
        }
        return typeof value.method === "string" ? null : "method must be a string";
      }),
      output: schema<EmbedReadPackedOutput | undefined>((value) =>
        value === undefined || isEmbedReadPackedOutput(value)
          ? null
          : "output must be a packed embed read",
      ),
      errors: DASHBOARD_RPC_ERRORS,
    },
  },
} satisfies Rpc.PortableDefinition;

export const DASHBOARD_HEALTH: DashboardHealth = {
  app: "opencode-quota-gui",
  contractVersion: DASHBOARD_CONTRACT_VERSION,
};

/**
 * Runtime guard for the event seam. It mirrors the RPC schema so a malformed or
 * unsafe payload is dropped before it can reach a window's presenter.
 */
export function isDashboardRpcQuotaNotificationData(
  value: unknown,
): value is DashboardRpcQuotaNotificationData {
  if (!isObject(value)) return false;
  if (!hasOnlyKeys(value, ["id", "kind", "title", "description"])) return false;
  if (!isSafeNotificationText(value.id, 256)) return false;
  if (
    typeof value.kind !== "string" ||
    !(QUOTA_NOTIFICATION_KINDS as readonly string[]).includes(value.kind)
  ) {
    return false;
  }
  if (!isSafeNotificationText(value.title, 200)) return false;
  return value.description === undefined || isSafeNotificationText(value.description, 1024);
}
