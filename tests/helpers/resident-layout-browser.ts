import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * One resident headless Chromium for the whole Vitest run, plus the renderer
 * the layout probes drive.
 *
 * The layout probes used to cold-start a browser per measured page with
 * `--dump-dom`. A cold multi-process start needs a few seconds of CPU, and the
 * suite runs up to `availableParallelism - 1` workers beside the probe, so a
 * start that takes ~1 s alone measured 20-40 s under load — past the 30 s test
 * timeout, with no single measurement failing. The resident browser removes
 * that race instead of widening any budget: `globalSetup` launches it before
 * any worker exists, while the machine is still idle, and every probe
 * afterwards renders its page in a fresh target over CDP and closes the
 * target, waiting only on CDP's own events.
 *
 * `node:net` carries the WebSocket by hand because the DOM project's happy-dom
 * environment replaces the global `WebSocket` with a mock that cannot connect.
 */

/** Same discovery the probes have always used; `QG_LAYOUT_BROWSER` wins. */
export function findLayoutBrowser(): string | undefined {
  const candidates = [
    process.env.QG_LAYOUT_BROWSER,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return candidates.find((candidate): candidate is string => {
    return Boolean(candidate) && existsSync(candidate);
  });
}

const RESIDENT_ENV = "QG_RESIDENT_LAYOUT_BROWSER";

interface ResidentEndpoint {
  /** `ws://127.0.0.1:<port>` + the browser target's path from DevToolsActivePort. */
  wsUrl: string;
  profileDir: string;
  pid: number;
}

let resident: ResidentBrowser | undefined;

/** Named entry points for vitest's `globalSetup`. */
export const setup = setupResidentLayoutBrowser;
export const teardown = teardownResidentLayoutBrowser;

/**
 * globalSetup: start the browser while the machine is idle and publish the
 * endpoint through the environment, which forked workers inherit. A failure
 * here must never fail the run — the probes keep their cold-start path.
 */
export async function setupResidentLayoutBrowser(): Promise<void> {
  if (process.env[RESIDENT_ENV] !== undefined) return;
  const browser = findLayoutBrowser();
  if (browser === undefined) return;
  try {
    const endpoint = await launchBrowser(browser);
    process.env[RESIDENT_ENV] = JSON.stringify(endpoint);
  } catch {
    // Probes fall back to a cold start, as they did before this helper existed.
  }
}

/** globalSetup teardown: close the browser, best-effort, never throwing. */
export async function teardownResidentLayoutBrowser(): Promise<void> {
  const raw = process.env[RESIDENT_ENV];
  if (raw === undefined) return;
  delete process.env[RESIDENT_ENV];
  let endpoint: ResidentEndpoint;
  try {
    endpoint = JSON.parse(raw) as ResidentEndpoint;
  } catch {
    return;
  }
  try {
    const connection = await CdpConnection.open(endpoint.wsUrl, 5_000);
    // Bounded: a browser that never answers the graceful close is killed below.
    await Promise.race([
      connection.call("Browser.close", {}),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]).catch(() => {});
    connection.destroy();
  } catch {
    // The tree kill below is the backstop.
  }
  try {
    // The browser process owns worker children that hold profile files open:
    // kill the tree and wait for the killer to report, bounded. On other
    // platforms SIGTERM to the browser process brings the children down.
    if (process.platform === "win32") {
      await Promise.race([
        new Promise<void>((resolve) => {
          const kill = spawn("taskkill", ["/PID", String(endpoint.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          kill.on("close", () => resolve());
          kill.on("error", () => resolve());
        }),
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
    } else {
      try {
        process.kill(endpoint.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  } catch {
    // Best effort; a leftover browser dies with the run's process tree.
  }
  try {
    rmSync(endpoint.profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {
    // A profile directory left in the OS temp area is harmless; failing the run
    // over it is not.
  }
}

async function launchBrowser(browser: string): Promise<ResidentEndpoint> {
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "qg-resident-browser-"));
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  try {
    // DevToolsActivePort is Chromium's own readiness signal: it appears with
    // the port and browser-target path once the debug endpoint accepts.
    const portFile = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error("the resident layout browser exited during startup");
      }
      if (existsSync(portFile)) {
        const [port, targetPath] = readFileSync(portFile, "utf8").trim().split("\n");
        if (
          port !== undefined &&
          targetPath !== undefined &&
          port !== "" &&
          child.pid !== undefined
        ) {
          return { wsUrl: `ws://127.0.0.1:${port}${targetPath}`, profileDir, pid: child.pid };
        }
      }
      if (Date.now() > deadline) throw new Error("the resident layout browser never opened CDP");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } catch (error) {
    try {
      child.kill();
    } catch {
      // Nothing to clean up beyond the profile directory.
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
}

/** One browser-level CDP connection with correlated request ids. */
class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly eventWaiters: { key: string; resolve: () => void }[] = [];
  private buffer = Buffer.alloc(0);

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => this.failAll(new Error("the resident layout browser dropped CDP")));
    socket.on("close", () => this.failAll(new Error("the resident layout browser closed CDP")));
  }

  static open(wsUrl: string, timeoutMs: number): Promise<CdpConnection> {
    const url = new URL(wsUrl);
    const socket = net.connect(Number(url.port), url.hostname);
    return new Promise<CdpConnection>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("the resident layout browser's CDP endpoint did not answer"));
      }, timeoutMs);
      let handshakeDone = false;
      let received = Buffer.alloc(0);
      const fail = (error: Error) => {
        if (handshakeDone) return;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      socket.setTimeout(timeoutMs, () => fail(new Error("the CDP handshake timed out")));
      socket.on("error", fail);
      socket.on("data", (chunk: Buffer) => {
        if (handshakeDone) return;
        received = Buffer.concat([received, chunk]);
        const end = received.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = received.subarray(0, end).toString("latin1");
        if (!/^HTTP\/1\.1 101 /mu.test(head)) {
          fail(new Error("the resident layout browser refused the CDP handshake"));
          return;
        }
        handshakeDone = true;
        clearTimeout(timer);
        socket.removeAllListeners("data");
        socket.removeAllListeners("error");
        socket.setTimeout(0);
        const connection = new CdpConnection(socket);
        // Bytes of the first CDP frame may share the handshake chunk.
        const rest = received.subarray(end + 4);
        if (rest.length > 0) connection.receive(rest);
        resolve(connection);
      });
      socket.write(
        `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
          `Host: ${url.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
  }

  call(method: string, params: unknown, sessionId?: string): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(
        encodeFrame(
          JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
        ),
      );
    });
  }

  waitEvent(method: string, sessionId: string, timeoutMs: number): Promise<void> {
    const key = `${sessionId}:${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.eventWaiters.findIndex((waiter) => waiter.key === key);
        if (index !== -1) this.eventWaiters.splice(index, 1);
        reject(new Error(`the resident layout browser never fired ${method}`));
      }, timeoutMs);
      this.eventWaiters.push({
        key,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      // Best effort; the process kill is the backstop.
    }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    for (const waiter of this.eventWaiters.splice(0)) waiter.resolve();
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = decodeFrame(this.buffer);
      if (frame === undefined) return;
      this.buffer = frame.rest;
      if (frame.opcode === 9) {
        // A ping is answered with an identical pong, masked as the client must.
        this.socket.write(encodeFrame(frame.payload, 10));
        continue;
      }
      if (frame.opcode !== 1) continue;
      let message: {
        id?: number;
        method?: string;
        sessionId?: string;
        error?: unknown;
        result?: unknown;
      };
      try {
        message = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        continue;
      }
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (entry !== undefined) {
          this.pending.delete(message.id);
          if (message.error !== undefined) {
            entry.reject(new Error(`CDP call failed: ${JSON.stringify(message.error)}`));
          } else {
            entry.resolve(message.result);
          }
        }
        continue;
      }
      if (message.method !== undefined && message.sessionId !== undefined) {
        const key = `${message.sessionId}:${message.method}`;
        for (let index = this.eventWaiters.length - 1; index >= 0; index -= 1) {
          if (this.eventWaiters[index]?.key === key) {
            this.eventWaiters.splice(index, 1)[0]?.resolve();
          }
        }
      }
    }
  }
}

function encodeFrame(payload: Buffer | string, opcode = 1): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const mask = randomBytes(4);
  const masked = Buffer.from(body);
  for (let index = 0; index < masked.length; index += 1) {
    masked[index] ^= mask[index % 4];
  }
  let header: Buffer;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
  } else if (body.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

function decodeFrame(
  buffer: Buffer,
): { opcode: number; payload: Buffer; rest: Buffer } | undefined {
  if (buffer.length < 2) return undefined;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return undefined;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    length = Number(big);
    offset = 10;
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return undefined;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) {
    const mask = buffer.subarray(maskOffset, maskOffset + 4);
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] ^= mask[index % 4];
    }
  }
  return { opcode, payload, rest: buffer.subarray(offset + length) };
}

/** Thrown when no resident browser is reachable and the caller should cold-start. */
export class ResidentBrowserUnavailable extends Error {}

class ResidentBrowser {
  private connection: CdpConnection | undefined;

  constructor(private readonly endpoint: ResidentEndpoint) {}

  async render(html: string, viewport: { width: number; height: number }): Promise<string> {
    let connection = this.connection;
    if (connection === undefined) {
      connection = await CdpConnection.open(this.endpoint.wsUrl, 10_000);
      this.connection = connection;
    }
    const scratch = mkdtempSync(path.join(os.tmpdir(), "qg-layout-probe-"));
    const page = path.join(scratch, "layout.html");
    writeFileSync(page, html, "utf8");
    let targetId: string | undefined;
    try {
      const created = (await connection.call("Target.createTarget", { url: "about:blank" })) as {
        targetId: string;
      };
      targetId = created.targetId;
      const attached = (await connection.call("Target.attachToTarget", {
        targetId,
        flatten: true,
      })) as { sessionId: string };
      const sessionId = attached.sessionId;
      await connection.call("Page.enable", {}, sessionId);
      await connection.call(
        "Emulation.setDeviceMetricsOverride",
        { ...viewport, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      const loaded = connection.waitEvent("Page.loadEventFired", sessionId, 60_000);
      await connection.call("Page.navigate", { url: pathToFileURL(page).href }, sessionId);
      await loaded;
      const evaluated = (await connection.call(
        "Runtime.evaluate",
        { expression: "document.documentElement.outerHTML", returnByValue: true },
        sessionId,
      )) as { result: { value?: string } };
      const dom = evaluated.result.value;
      if (dom === undefined) throw new Error("the layout probe rendered no DOM");
      return `<!doctype html>${dom}`;
    } catch (error) {
      // A broken browser must not poison the shared connection or the next probe.
      this.connection = undefined;
      connection.destroy();
      throw error;
    } finally {
      if (targetId !== undefined && this.connection === connection) {
        try {
          await connection.call("Target.closeTarget", { targetId });
        } catch {
          // Reported by the render call itself; nothing else to do.
        }
      }
      rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

async function openResident(): Promise<ResidentBrowser> {
  const raw = process.env[RESIDENT_ENV];
  if (raw === undefined) throw new ResidentBrowserUnavailable();
  let endpoint: ResidentEndpoint;
  try {
    endpoint = JSON.parse(raw) as ResidentEndpoint;
  } catch {
    throw new ResidentBrowserUnavailable();
  }
  let probe: CdpConnection;
  try {
    probe = await CdpConnection.open(endpoint.wsUrl, 10_000);
  } catch {
    throw new ResidentBrowserUnavailable();
  }
  probe.destroy();
  return new ResidentBrowser(endpoint);
}

/**
 * Render one probe page and return its DOM, as `--dump-dom` printed it. The
 * resident browser renders it in a fresh target; when no resident browser is
 * reachable, the caller falls back to the cold start the probes always paid.
 */
export async function renderLayoutDom(
  html: string,
  viewport: { width: number; height: number },
): Promise<string> {
  if (resident === undefined) resident = await openResident().catch(() => undefined);
  if (resident !== undefined) return await resident.render(html, viewport);
  const browser = findLayoutBrowser();
  if (browser === undefined) throw new Error("no local Chromium is available");
  return renderLayoutDomColdStart(browser, html, viewport);
}

/** The cold start the probes paid before the resident browser existed. */
export function renderLayoutDomColdStart(
  browser: string,
  html: string,
  viewport: { width: number; height: number },
): string {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "qg-layout-probe-"));
  const page = path.join(scratch, "layout.html");
  writeFileSync(page, html, "utf8");
  try {
    return execFileSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        `--user-data-dir=${path.join(scratch, "profile")}`,
        `--window-size=${viewport.width},${viewport.height}`,
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}
