import { describe, expect, it, vi } from "vitest";
import { DASHBOARD_RPC_ID } from "../src/contracts/dashboard.js";
import { createDashboardReads } from "../src/psychoscript/data/rpc.js";

/**
 * The read seam's error mapping.
 *
 * `Server.RpcAsync` resolves for a timeout, an unreachable host and a server
 * error alike, so the seam is the one place that turns an answer into either
 * data or a typed failure. Nothing below treats an empty body as an empty
 * result, and nothing below retries.
 *
 * A deadline is recognised by the call that carried one rather than by the
 * sentence the host put in `error`, which the contract documents only as "why it
 * failed": the held viewer's renewal is decided on that class, and a host that
 * words its answer differently must not change it.
 */

const ENDPOINT = `POST /api/rpc/${DASHBOARD_RPC_ID}`;

function createRequest() {
  const request =
    vi.fn<
      (
        rpcId: string,
        method: string,
        input: unknown,
        options: unknown,
      ) => Promise<{ ok: boolean; status: number; json?: unknown; text: string; error?: string }>
    >();
  return { request, reads: createDashboardReads(request) };
}

describe("the read seam", () => {
  it("moves a decoded body into the caller's result and forgets the last failure", async () => {
    const { request, reads } = createRequest();
    const snapshot = { cards: [] };
    request.mockResolvedValueOnce({ ok: true, status: 200, json: { output: snapshot }, text: "" });

    const outcome = await reads.read<typeof snapshot>("quota", {});
    expect(outcome).toEqual({ ok: true, data: snapshot });
    expect(reads.failure("quota")).toBeUndefined();
    expect(request).toHaveBeenCalledWith(DASHBOARD_RPC_ID, "quota", {}, undefined);
  });

  it("reads the route's envelope rather than the body it wraps", async () => {
    // `Server.RpcAsync` answers `{ output }`, not the DTO
    // (packages/server/src/handlers/rpc.ts:10-18 at v2.6.4): taking the envelope
    // for data would hand every view an object its decoders reject.
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: { output: { cards: [] } },
      text: "",
    });
    expect(await reads.read("quota", {})).toEqual({ ok: true, data: { cards: [] } });
  });

  it("refuses a body that is not the envelope, and one that answers no output", async () => {
    const { request, reads } = createRequest();
    const message = `${ENDPOINT}/quota: the answer carried no RPC output`;

    // A DTO body is not this route's shape, so it is not data.
    request.mockResolvedValueOnce({ ok: true, status: 200, json: { cards: [] }, text: "" });
    expect(await reads.read("quota", {})).toEqual({
      ok: false,
      error: { kind: "malformed", status: 200, message },
    });

    // `{}` is the route's undefined output, and a dashboard read always has a DTO.
    request.mockResolvedValueOnce({ ok: true, status: 200, json: {}, text: "" });
    expect(await reads.read("quota", {})).toEqual({
      ok: false,
      error: { kind: "malformed", status: 200, message },
    });
  });

  it("maps a rejected answer to a typed failure instead of data", async () => {
    const { request, reads } = createRequest();
    const message = `${ENDPOINT}/quota: quota-unavailable`;
    request.mockResolvedValueOnce({ ok: false, status: 500, text: "", error: message });

    const outcome = await reads.read("quota", {});
    expect(outcome).toEqual({
      ok: false,
      error: { kind: "rejected", status: 500, message },
    });
    expect(reads.failure("quota")).toEqual({ kind: "rejected", status: 500, message });

    // The next success clears it.
    request.mockResolvedValueOnce({ ok: true, status: 200, json: { output: {} }, text: "" });
    await reads.read("quota", {});
    expect(reads.failure("quota")).toBeUndefined();
  });

  it("maps a 2xx answer with no JSON body to a failure, never to empty data", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({ ok: true, status: 200, text: "" });

    const outcome = await reads.read("settings", {});
    expect(outcome).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        status: 200,
        message: `${ENDPOINT}/settings: the answer carried no RPC output`,
      },
    });
  });

  it("reads a status-0 answer to a call it gave a deadline as that deadline", async () => {
    const { request, reads } = createRequest();
    // The host's sentence for a failed call is not the class: the contract
    // documents `error` only as "why it failed" (`opencode.d.ts:6224-6225`), so
    // a deadline is recognised by the request that carried one.
    const message = `${ENDPOINT}/usageActivity: the request expired`;
    request.mockResolvedValueOnce({ ok: false, status: 0, text: "", error: message });

    const outcome = await reads.read("usageActivity", {});
    expect(outcome).toEqual({
      ok: false,
      error: { kind: "timeout", status: 0, message },
    });
  });

  it("keeps a status-0 answer to a call without a deadline apart from one with", async () => {
    const { request, reads } = createRequest();
    // `quota` takes the host's own default deadline, so the seam never asked for
    // one of its own: nothing answered, and no wording makes that a deadline.
    request.mockResolvedValueOnce({ ok: false, status: 0, text: "", error: "the request expired" });
    expect(await reads.read("quota", {})).toEqual({
      ok: false,
      error: { kind: "unreachable", status: 0, message: "the request expired" },
    });

    // The same answer to a heavy read, which did ask for 180 s.
    request.mockResolvedValueOnce({ ok: false, status: 0, text: "", error: "fetch failed" });
    expect(await reads.read("home", {})).toEqual({
      ok: false,
      error: { kind: "timeout", status: 0, message: "fetch failed" },
    });
  });

  it("reads a viewer's status-0 answer as no transport, since it carries no deadline", async () => {
    const { request, reads } = createRequest();
    // A lease is answered at once, so it asks for no deadline of its own: a
    // status-0 answer is no transport, whatever wording the host sent.
    const message = `${ENDPOINT}/watch: the connection went away`;
    request.mockResolvedValueOnce({ ok: false, status: 0, text: "", error: message });

    expect(await reads.watch({ scope: "quota", attemptNonce: "a1" })).toEqual({
      ok: false,
      error: { kind: "unreachable", status: 0, message },
    });
  });

  it("names the request when the transport sent no message", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({ ok: false, status: 0, text: "" });
    expect(await reads.read("quota", {})).toEqual({
      ok: false,
      error: { kind: "unreachable", status: 0, message: `${ENDPOINT}/quota: no answer` },
    });

    request.mockResolvedValueOnce({ ok: false, status: 503, text: "" });
    expect(await reads.read("quota", {})).toEqual({
      ok: false,
      error: { kind: "rejected", status: 503, message: `${ENDPOINT}/quota: HTTP 503` },
    });
  });

  it("reports a throwing transport as a failure instead of rejecting", async () => {
    const { request, reads } = createRequest();
    request.mockRejectedValueOnce(new Error("the half is gone"));

    const outcome = await reads.read("quota", {});
    expect(outcome).toEqual({
      ok: false,
      error: { kind: "unreachable", status: 0, message: "the half is gone" },
    });
    expect(reads.failure("quota")?.message).toBe("the half is gone");
  });

  it("asks for a long deadline on heavy reads and a short one on settings, health and writes", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValue({ ok: true, status: 200, json: { output: {} }, text: "" });

    for (const method of ["usage", "usageActivity", "home", "groups"] as const) {
      await reads.read(method, {});
      expect(request).toHaveBeenLastCalledWith(DASHBOARD_RPC_ID, method, {}, { timeout: 180 });
    }

    // Settings, health and the writes now carry their own short deadline.
    for (const method of [
      "settings",
      "health",
      "saveSettings",
      "saveVisibility",
      "importApply",
      "openSettingsFile",
    ] as const) {
      await reads.read(method, {});
      expect(request).toHaveBeenLastCalledWith(DASHBOARD_RPC_ID, method, {}, { timeout: 15 });
    }

    // A delete waits for a running import to finish, so 15 s would call it failed.
    await reads.read("deleteImportedHistory", {});
    expect(request).toHaveBeenLastCalledWith(
      DASHBOARD_RPC_ID,
      "deleteImportedHistory",
      {},
      { timeout: 180 },
    );

    for (const method of ["quota", "session", "diagnostics", "importPreview"] as const) {
      await reads.read(method, {});
      expect(request).toHaveBeenLastCalledWith(DASHBOARD_RPC_ID, method, {}, undefined);
    }
  });

  it("passes the caller's directory without inventing a deadline", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValue({ ok: true, status: 200, json: { output: {} }, text: "" });

    await reads.read("session", { sessionId: "s1" }, { directory: "/workspace" });
    expect(request).toHaveBeenLastCalledWith(
      DASHBOARD_RPC_ID,
      "session",
      { sessionId: "s1" },
      { directory: "/workspace" },
    );

    await reads.read("home", { range: "1d" }, { directory: "/workspace" });
    expect(request).toHaveBeenLastCalledWith(
      DASHBOARD_RPC_ID,
      "home",
      { range: "1d" },
      { directory: "/workspace", timeout: 180 },
    );
  });

  it("leases a viewer with the scoped input and no deadline", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: { output: { active: true } },
      text: "",
    });

    const outcome = await reads.watch({ scope: "analytics", attemptNonce: "a1-abcd", lease: true });
    expect(outcome).toEqual({ ok: true, data: { active: true } });
    expect(request).toHaveBeenLastCalledWith(
      DASHBOARD_RPC_ID,
      "watch",
      { scope: "analytics", attemptNonce: "a1-abcd", lease: true },
      undefined,
    );
  });

  it("sends a plain renewal without a nonce", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: { output: { active: true } },
      text: "",
    });

    await reads.watch({ scope: "analytics", lease: true });
    // The nonce belongs to the attempt, not to every tick.
    expect(request).toHaveBeenLastCalledWith(
      DASHBOARD_RPC_ID,
      "watch",
      { scope: "analytics", lease: true },
      undefined,
    );
  });

  it("records a viewer's failure under the watch method", async () => {
    const { request, reads } = createRequest();
    request.mockResolvedValueOnce({ ok: false, status: 500, text: "", error: "watch-refused" });

    const outcome = await reads.watch({ scope: "quota", attemptNonce: "a1" });
    expect(outcome).toEqual({
      ok: false,
      error: { kind: "rejected", status: 500, message: "watch-refused" },
    });
    expect(reads.failure("watch")?.message).toBe("watch-refused");
  });
});
