/**
 * The one seam every dashboard read goes through.
 *
 * `Server.RpcAsync` answers with a `ServerResponse`, not with data: it resolves
 * for a timeout, a refused connection and a server error alike, and its `json`
 * is the RPC route's `{ output }` envelope rather than the DTO
 * (`../../contracts/rpc-response.ts`). Unwrapping it in one place is what keeps
 * "there is no data" from ever being mistaken for data — an `ok: false` answer
 * and a 2xx answer that is not the envelope are both typed failures here, and a
 * caller's success branch only ever holds decoded JSON.
 *
 * The seam also owns the transport timing the RPC contract leaves to callers:
 * the four reads that aggregate history get a 180 s deadline, settings, health
 * and the writes 15 s, everything else takes the host's default, and a held
 * viewer gets the whole 300 s the contract allows. Only a call that carried one of those deadlines can end as a deadline:
 * a status-0 answer to a call we gave no `timeout` is reported as no transport,
 * whatever sentence the host put in `error`.
 *
 * It records the last failure per method so a view can render one — there is no
 * backoff and no retry timer: the next invalidation event or an explicit retry
 * reads again.
 */
import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import { decodeRpcOutput } from "../../contracts/rpc-response.js";

/** Every method the dashboard RPC definition registers. */
export type DataReadMethod =
  | "health"
  | "diagnostics"
  | "quota"
  | "usage"
  | "usageActivity"
  | "home"
  | "groups"
  | "project"
  | "session"
  | "settings"
  | "saveSettings"
  | "saveVisibility"
  | "importPreview"
  | "importApply"
  | "openSettingsFile"
  | "deleteImportedHistory"
  | "watch"
  /**
   * One session's newest eligible cache-observer invocation. The server walks
   * `message.list` for it, so no window ever pages.
   */
  | "cacheObserverHistory";

/** The scopes the server polls for while a window holds a viewer. */
export type ViewScope = "quota" | "analytics";

/**
 * The reads that aggregate history on the server. They outlive the host's
 * ordinary RPC deadline often enough that the client asks for its own, and the
 * relay runs only a couple of them at once (see `../embed/relay.ts`).
 */
export const HEAVY_READS: readonly DataReadMethod[] = ["usage", "usageActivity", "home", "groups"];
const HEAVY_READ_TIMEOUT_SECONDS = 180;

/**
 * The calls a person waits on with nothing else to look at: a lost answer must
 * fail soon enough to be retried. The rest take the host's default.
 */
const PROMPT_METHODS: readonly DataReadMethod[] = [
  "settings",
  "health",
  "saveSettings",
  "saveVisibility",
  "importApply",
  "openSettingsFile",
  "deleteImportedHistory",
];
const PROMPT_TIMEOUT_SECONDS = 15;

export type ReadFailureKind =
  /** The request's own deadline expired: nothing answered in time. */
  | "timeout"
  /** Nothing answered, and not a deadline: no transport at all. */
  | "unreachable"
  /** The server answered with a non-2xx status. */
  | "rejected"
  /** The server answered 2xx without the RPC's `{ output }` envelope, so there is nothing to present. */
  | "malformed";

export interface ReadFailure {
  readonly kind: ReadFailureKind;
  /** The HTTP status; 0 when nothing answered. */
  readonly status: number;
  /** The transport's own message when it sent one, otherwise a fixed sentence. */
  readonly message: string;
}

export type ReadOutcome<Result> =
  | { readonly ok: true; readonly data: Result }
  | { readonly ok: false; readonly error: ReadFailure };

export interface ReadOptions {
  /** The workspace the read is scoped to, when the caller has one. */
  readonly directory?: string;
}

export interface WatchInput {
  readonly scope: ViewScope;
  /**
   * Correlates the source cutover snapshot on the server. It is sent when a
   * lease is (re)acquired, never on a plain renewal: the snapshot belongs to
   * the attempt, not to every tick.
   */
  readonly attemptNonce?: string;
  /** Leases the viewer: the server answers at once and releases it later. */
  readonly lease?: true;
}

export interface DashboardReads {
  /** Decodes one method's answer, or reports why there is none. */
  read<Result>(
    method: DataReadMethod,
    input?: unknown,
    options?: ReadOptions,
  ): Promise<ReadOutcome<Result>>;
  /** Leases one scoped viewer for a while; it answers at once. */
  watch(input: WatchInput): Promise<ReadOutcome<{ readonly active: boolean }>>;
  /** The method's last failure, cleared by its next success. */
  failure(method: DataReadMethod): ReadFailure | undefined;
}

/**
 * The host call this seam makes, narrowed to the argument it needs. The host
 * type itself belongs to the ambient contract; the seam names the shape so a
 * test can stand in for it.
 */
export type DashboardRpcRequest = (
  rpcId: string,
  method: string,
  input?: unknown,
  options?: { directory?: string; timeout?: number },
) => Promise<ServerResponse>;

/** The request a method is sent to; a failure message names it. */
export function readEndpoint(method: DataReadMethod): string {
  return `POST /api/rpc/${DASHBOARD_RPC_ID}/${method}`;
}

/** A thrown value's own message, when it carries one. */
export function errorMessage(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const { message } = error as { message?: unknown };
    if (typeof message === "string" && message.length > 0) return message;
  }
  return undefined;
}

/**
 * The transport options one method's call carries.
 *
 * Exported because the embedded dashboard's relay sends the same methods
 * through the same host call (`../embed/relay.ts`): the deadlines belong to the
 * method, not to the caller, so both callers read them from here rather than
 * keeping a second table that could drift.
 */
export function requestOptions(
  method: DataReadMethod,
  options: ReadOptions | undefined,
): { directory?: string; timeout?: number } | undefined {
  const timeout = HEAVY_READS.includes(method)
    ? HEAVY_READ_TIMEOUT_SECONDS
    : PROMPT_METHODS.includes(method)
      ? PROMPT_TIMEOUT_SECONDS
      : undefined;
  const directory = options?.directory;
  if (directory === undefined && timeout === undefined) return undefined;
  return {
    ...(directory === undefined ? {} : { directory }),
    ...(timeout === undefined ? {} : { timeout }),
  };
}

/**
 * Why a call failed, from what the caller knows rather than from the host's
 * wording.
 *
 * `ServerResponse.error` is documented only as "Why it failed"
 * (`opencode.d.ts:6224-6225`), so no sentence in it decides a class. What the
 * caller knows is whether it asked for a deadline at all — `ServerRequestOptions`
 * `timeout` (`opencode.d.ts:8270-8273`): a status-0 answer to a call that
 * carried one is that deadline expiring, which is exactly what the held viewer's
 * renewal reads. A status-0 answer to a call without one is no transport,
 * whatever the message says.
 */
function classify(
  method: DataReadMethod,
  response: ServerResponse,
  deadline: boolean,
): ReadFailure {
  const sent =
    typeof response.error === "string" && response.error.length > 0 ? response.error : undefined;
  if (response.status === 0) {
    return {
      kind: deadline ? "timeout" : "unreachable",
      status: 0,
      message: sent ?? `${readEndpoint(method)}: no answer`,
    };
  }
  return {
    kind: "rejected",
    status: response.status,
    message: sent ?? `${readEndpoint(method)}: HTTP ${response.status}`,
  };
}

/**
 * What a 2xx answer that is not the RPC's `{ output }` envelope means: nothing
 * to present.
 *
 * The route doubles as its own absence of output — `{}` is an undefined
 * return — and any other body is not this route's answer at all. A dashboard
 * read always has a DTO, so both are failures here, never empty data
 * (`../../contracts/rpc-response.ts`).
 */
function unexplained(method: DataReadMethod, status: number): ReadFailure {
  return {
    kind: "malformed",
    status,
    message: `${readEndpoint(method)}: the answer carried no RPC output`,
  };
}

export function createDashboardReads(request: DashboardRpcRequest): DashboardReads {
  const failures = new Map<DataReadMethod, ReadFailure>();

  async function call(
    method: DataReadMethod,
    input: unknown,
    options: { directory?: string; timeout?: number } | undefined,
  ): Promise<ReadOutcome<unknown>> {
    let response: ServerResponse;
    try {
      response = await request(DASHBOARD_RPC_ID, method, input, options);
    } catch (error) {
      // The contract resolves with a failure response; a rejection is a
      // transport defect, reported the same way so callers see one shape.
      const failure: ReadFailure = {
        kind: "unreachable",
        status: 0,
        message: errorMessage(error) ?? `${readEndpoint(method)}: the request failed`,
      };
      failures.set(method, failure);
      return { ok: false, error: failure };
    }

    if (response.ok === true) {
      // The envelope, not its body: `{ output: X }` carries X, and `{}` carries
      // no output at all.
      const decoded = decodeRpcOutput(response.json);
      if (decoded.kind === "output") {
        failures.delete(method);
        return { ok: true, data: decoded.output };
      }
      const failure = unexplained(method, response.status);
      failures.set(method, failure);
      return { ok: false, error: failure };
    }

    const failure = classify(method, response, options?.timeout !== undefined);
    failures.set(method, failure);
    return { ok: false, error: failure };
  }

  return {
    async read<Result>(
      method: DataReadMethod,
      input: unknown,
      options: ReadOptions | undefined,
    ): Promise<ReadOutcome<Result>> {
      const outcome = await call(method, input, requestOptions(method, options));
      // `=== false`, not `!outcome.ok`: the Psychoscript project is not
      // strict, and only an explicit comparison narrows the outcome's unions.
      if (outcome.ok === false) return { ok: false, error: outcome.error };
      // SAFETY: the seam's only job is to move the decoded JSON into the
      // caller's declared result type; a malformed body never reaches here.
      return { ok: true, data: outcome.data as Result };
    },

    async watch(input: WatchInput): Promise<ReadOutcome<{ readonly active: boolean }>> {
      const outcome = await call(
        "watch",
        {
          scope: input.scope,
          ...(input.attemptNonce === undefined ? {} : { attemptNonce: input.attemptNonce }),
          ...(input.lease === undefined ? {} : { lease: input.lease }),
        },
        undefined,
      );
      // `=== false`, not `!outcome.ok`: the Psychoscript project is not
      // strict, and only an explicit comparison narrows the outcome's unions.
      if (outcome.ok === false) return { ok: false, error: outcome.error };
      // SAFETY: the watch method's output is `{ active: boolean }`; the caller
      // treats anything else as a released viewer.
      return { ok: true, data: outcome.data as { readonly active: boolean } };
    },

    failure: (method) => failures.get(method),
  };
}
