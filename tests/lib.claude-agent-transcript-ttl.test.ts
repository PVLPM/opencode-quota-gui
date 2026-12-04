import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ClaudeSessionEvidence,
  claudeTranscriptPath,
  parseTranscriptTail,
  readClaudeObservedTtl,
} from "../src/lib/claude-agent-transcript-ttl.js";
import { readAppendedJsonLines } from "../src/lib/usage-import.js";

const SID = "123e4567-e89b-42d3-a456-426614174000";
const UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TOKENS = { input: 3, read: 100, write: 50 };

function record(
  over: { uuid?: string; id?: string; type?: string; usage?: Record<string, unknown> } = {},
): string {
  return JSON.stringify({
    type: over.type ?? "assistant",
    uuid: over.uuid ?? UUID,
    message: {
      id: over.id ?? "msg_1",
      content: [{ type: "text", text: "SECRET-SYNTHETIC-CONTENT" }],
      usage: over.usage ?? {
        input_tokens: 3,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 50,
        cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
      },
    },
  });
}

describe("parseTranscriptTail", () => {
  it("returns only numeric counters for the matched message", () => {
    expect(parseTranscriptTail(`${record()}\n`, UUID)).toEqual({
      input: 3,
      read: 100,
      write: 50,
      oneHour: 50,
      fiveMinute: 0,
    });
  });

  it("merges records that repeat a message id with the max of each counter", () => {
    const a = record({ uuid: "11111111-1111-4111-8111-111111111111", usage: { input_tokens: 1 } });
    const b = record({
      usage: {
        input_tokens: 3,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 50,
        cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
      },
    });
    expect(parseTranscriptTail(`${a}\n${b}\n`, UUID)).toMatchObject({ input: 3, oneHour: 50 });
  });

  it("ignores a partial trailing line and a missing uuid record", () => {
    expect(parseTranscriptTail(`${record()}`, UUID)).toBeUndefined();
    expect(parseTranscriptTail(`${record({ uuid: "x" })}\n`, UUID)).toBeUndefined();
    expect(parseTranscriptTail(`${record({ type: "user" })}\n`, UUID)).toBeUndefined();
    expect(parseTranscriptTail(`not json\n${record()}\n{"partial`, UUID)).toMatchObject({
      write: 50,
    });
  });

  it("leaves missing counters undefined instead of zero", () => {
    const parsed = parseTranscriptTail(`${record({ usage: { input_tokens: 3 } })}\n`, UUID);
    expect(parsed).toEqual({ input: 3 });
  });

  it("reports a missing split as undefined fields", () => {
    const line = record({
      usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
    });
    const parsed = parseTranscriptTail(`${line}\n`, UUID);
    expect(parsed?.oneHour).toBeUndefined();
    expect(parsed?.fiveMinute).toBeUndefined();
  });
});

describe("claudeTranscriptPath", () => {
  it("encodes every non-alphanumeric cwd character as a dash under the config dir", () => {
    const path = claudeTranscriptPath({
      directory: "C:\\Users\\Test User\\proj.one",
      nativeSessionId: SID,
      env: { CLAUDE_CONFIG_DIR: join(tmpdir(), "cfg") },
      home: "unused",
    });
    expect(path).toBe(
      join(tmpdir(), "cfg", "projects", "C--Users-Test-User-proj-one", `${SID}.jsonl`),
    );
  });

  it("defaults to ~/.claude", () => {
    expect(
      claudeTranscriptPath({ directory: "/a/b", nativeSessionId: SID, env: {}, home: "/home/u" }),
    ).toBe(join("/home/u", ".claude", "projects", "-a-b", `${SID}.jsonl`));
  });

  it.each([
    "../x",
    `${SID}/..`,
    "",
    "not-a-uuid",
    `${SID}.jsonl`,
    `${SID}\\..\\x`,
  ])("rejects non-UUID session id %j", (id) => {
    expect(
      claudeTranscriptPath({ directory: "/a", nativeSessionId: id, env: {}, home: "/h" }),
    ).toBeUndefined();
  });

  it("treats an encoded name longer than 200 characters as unavailable", () => {
    expect(
      claudeTranscriptPath({
        directory: `/${"a".repeat(200)}`,
        nativeSessionId: SID,
        env: {},
        home: "/h",
      }),
    ).toBeUndefined();
    expect(
      claudeTranscriptPath({
        directory: `/${"a".repeat(199)}`,
        nativeSessionId: SID,
        env: {},
        home: "/h",
      }),
    ).toBeDefined();
  });
});

describe("readClaudeObservedTtl", () => {
  let root: string;
  let directory: string;
  const env = () => ({ CLAUDE_CONFIG_DIR: root });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ocq-claude-ttl-"));
    directory = "C:\\Users\\Synthetic User\\repo";
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function write(content: string): Promise<string> {
    const path = claudeTranscriptPath({
      directory,
      nativeSessionId: SID,
      env: env(),
      home: "unused",
    })!;
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
    return path;
  }
  const readOutcome = (
    tokens = TOKENS,
    evidence?: ClaudeSessionEvidence,
    deps?: Parameters<typeof readClaudeObservedTtl>[1],
  ) =>
    readClaudeObservedTtl(
      {
        directory,
        nativeSessionId: SID,
        nativeMessageId: UUID,
        tokens,
        ...(evidence === undefined ? {} : { evidence }),
        env: env(),
        home: "unused",
      },
      deps,
    );
  const read = async (
    tokens = TOKENS,
    evidence?: ClaudeSessionEvidence,
    deps?: Parameters<typeof readClaudeObservedTtl>[1],
  ) => (await readOutcome(tokens, evidence, deps)).result;

  /** Records the byte range each session scan covered. */
  function recordingLines() {
    const ranges: Array<{ from: number; to: number }> = [];
    const spy = vi.fn(
      async (
        path: string,
        from: number,
        to: number,
        onLine: (line: string) => void,
        maxBytes?: number,
      ) => {
        ranges.push({ from, to });
        return readAppendedJsonLines(path, from, to, onLine, maxBytes);
      },
    );
    return { spy: spy as unknown as typeof readAppendedJsonLines, ranges };
  }

  const FRESH_1H = {
    input_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 50,
    cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
  };
  const FRESH_TOKENS = { input: 3, read: 0, write: 50 };
  const EARLY_UUID = "11111111-1111-4111-8111-111111111111";
  /** A record written before the step under test, to build the session's history. */
  const earlier = (usage: Record<string, unknown>) =>
    `${record({ uuid: EARLY_UUID, id: "msg_early", usage })}\n`;
  const ONE_HOUR_WRITE = {
    input_tokens: 1,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 50,
    cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
  };
  const FIVE_MINUTE_WRITE = {
    input_tokens: 1,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 50,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 50 },
  };
  /** A fully cached step: it read this session's entries and wrote none of its own. */
  const CACHED = {
    input_tokens: 3,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  };
  const CACHED_TOKENS = { input: 3, read: 100, write: 0 };

  it("promotes a cold first step whose writes are 1h-only", async () => {
    await write(`${record({ usage: FRESH_1H })}\n`);
    expect(await read(FRESH_TOKENS)).toBe("1h");
  });

  it("promotes a warm step when the session wrote no 5m entry", async () => {
    // A large read of this session's earlier 1-hour entries beside a small new 1h write.
    await write(`${record()}\n`);
    expect(await read()).toBe("1h");
  });

  it("promotes a fully cached step in a session that wrote only 1h", async () => {
    await write(`${earlier(ONE_HOUR_WRITE)}${record({ usage: CACHED })}\n`);
    expect(await read(CACHED_TOKENS)).toBe("1h");
  });

  it("leaves a fully cached step unchanged when the session never wrote a 1h entry", async () => {
    await write(`${record({ usage: CACHED })}\n`);
    expect(await read(CACHED_TOKENS)).toBe("unchanged");
  });

  it("keeps the 5-minute estimate once the session wrote any 5m entry", async () => {
    await write(
      `${earlier(FIVE_MINUTE_WRITE)}${record({
        usage: { ...ONE_HOUR_WRITE, input_tokens: 3, cache_read_input_tokens: 100 },
      })}\n`,
    );
    expect(await read()).toBe("unchanged");
  });

  it("keeps the 5-minute estimate for an API-key style session of 5m writes", async () => {
    await write(`${earlier(FIVE_MINUTE_WRITE)}${record({ usage: FIVE_MINUTE_WRITE })}\n`);
    expect(await read({ input: 1, read: 0, write: 50 })).toBe("unchanged");
  });

  it("keeps the 5-minute estimate when an earlier record's 1h split misses its writes", async () => {
    await write(
      `${earlier({
        input_tokens: 1,
        cache_creation_input_tokens: 50,
        cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 },
      })}${record()}\n`,
    );
    expect(await read()).toBe("unchanged");
  });

  it("does not trust a host-normalized zero read when the SDK record shows reads", async () => {
    await write(`${record()}\n`);
    expect(await read({ input: 3, read: 0, write: 50 })).toBe("unchanged");
  });

  it("does not promote when the SDK record lacks a read counter", async () => {
    const { cache_read_input_tokens: _omit, ...withoutRead } = FRESH_1H;
    await write(`${record({ usage: withoutRead })}\n`);
    expect(await read(FRESH_TOKENS)).toBe("unchanged");
  });

  it.each([
    ["5m writes", { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 50 }],
    ["mixed writes", { ephemeral_1h_input_tokens: 20, ephemeral_5m_input_tokens: 30 }],
    ["zero writes", { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }],
    ["unparseable split", { ephemeral_1h_input_tokens: "50", ephemeral_5m_input_tokens: 0 }],
    ["missing 5m", { ephemeral_1h_input_tokens: 50 }],
  ])("leaves %s unchanged", async (_name, split) => {
    await write(
      `${record({
        usage: {
          input_tokens: 3,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens:
            split.ephemeral_1h_input_tokens === 0 && split.ephemeral_5m_input_tokens === 0 ? 0 : 50,
          cache_creation: split,
        },
      })}\n`,
    );
    const tokens =
      split.ephemeral_1h_input_tokens === 0 && split.ephemeral_5m_input_tokens === 0
        ? { ...TOKENS, write: 0 }
        : TOKENS;
    expect(await read(tokens)).toBe("unchanged");
  });

  it("leaves a 1h count below the total writes unchanged", async () => {
    await write(
      `${record({
        usage: {
          input_tokens: 3,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 50,
          cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 },
        },
      })}\n`,
    );
    expect(await read()).toBe("unchanged");
  });

  it.each([
    ["cache_creation_input_tokens", { input_tokens: 3, cache_read_input_tokens: 100 }],
    ["input_tokens", { cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }],
    ["cache_read_input_tokens", { input_tokens: 3, cache_creation_input_tokens: 0 }],
  ])("never treats a missing %s as zero", async (_name, usage) => {
    await write(
      `${record({
        usage: {
          ...usage,
          cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
        },
      })}\n`,
    );
    expect(await read({ input: 0, read: 0, write: 0 })).toBe("unchanged");
    expect(await read({ input: 3, read: 100, write: 0 })).toBe("unchanged");
  });

  it("parses later records after a tail cut inside a multi-byte character", async () => {
    const filler = `${record({ uuid: "22222222-2222-4222-8222-222222222222", id: "msg_0", usage: { input_tokens: 1 } }).replace("SECRET-SYNTHETIC-CONTENT", "日本語😀日本語")}\n`;
    // Pad so the 256 KiB boundary falls inside a 3/4-byte character at several offsets.
    for (const pad of ["", "a", "ab", "abc"]) {
      await write(`${pad}${filler.repeat(4000)}${record({ usage: FRESH_1H })}\n`);
      expect(await read(FRESH_TOKENS)).toBe("1h");
    }
  });

  it("leaves a counter mismatch unchanged", async () => {
    await write(`${record()}\n`);
    expect(await read({ ...TOKENS, input: 4 })).toBe("unchanged");
    expect(await read({ ...TOKENS, read: 99 })).toBe("unchanged");
    expect(await read({ ...TOKENS, write: 51 })).toBe("unchanged");
  });

  it("asks for a retry when the file or the uuid record is not there yet", async () => {
    expect(await read()).toBe("retry");
    await write(`${record({ uuid: "11111111-1111-4111-8111-111111111111" })}\n`);
    expect(await read()).toBe("retry");
  });

  it("is unchanged for an invalid session id and never opens a file", async () => {
    const openSpy = vi.fn();
    const result = await readClaudeObservedTtl(
      {
        directory,
        nativeSessionId: "../etc/passwd",
        nativeMessageId: UUID,
        tokens: TOKENS,
        env: env(),
        home: "x",
      },
      { open: openSpy as unknown as typeof open },
    );
    expect(result.result).toBe("unchanged");
    expect(openSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["a relative path", "relative/claude"],
    ["a whitespace-padded path", ` ${join(tmpdir(), "cfg")} `],
    ["an empty value", ""],
    ["a UNC path", "\\\\server\\share\\claude"],
    ["a forward-slash UNC path", "//server/share/claude"],
  ])("fails closed for CLAUDE_CONFIG_DIR as %s", async (_name, configDir) => {
    const openSpy = vi.fn();
    const result = await readClaudeObservedTtl(
      {
        directory,
        nativeSessionId: SID,
        nativeMessageId: UUID,
        tokens: TOKENS,
        env: { CLAUDE_CONFIG_DIR: configDir },
        home: "unused",
      },
      { open: openSpy as unknown as typeof open },
    );
    expect(result.result).toBe("unchanged");
    expect(openSpy).not.toHaveBeenCalled();
    expect(
      claudeTranscriptPath({
        directory,
        nativeSessionId: SID,
        env: { CLAUDE_CONFIG_DIR: configDir },
        home: "unused",
      }),
    ).toBeUndefined();
  });

  it("rejects a non-regular file without reading it and closes the handle", async () => {
    const readSpy = vi.fn();
    const close = vi.fn(async () => undefined);
    const fakeOpen = vi.fn(async () => ({
      stat: async () => ({ isFile: () => false, size: 10 }),
      read: readSpy,
      close,
    }));
    expect(await read(TOKENS, undefined, { open: fakeOpen as unknown as typeof open })).toBe(
      "unchanged",
    );
    expect(readSpy).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens read-only", async () => {
    await write(`${record()}\n`);
    const openSpy = vi.fn(open);
    await read(TOKENS, undefined, { open: openSpy as typeof open });
    const flags = openSpy.mock.calls[0]?.[1] as number | string;
    const { constants } = await import("node:fs");
    expect(typeof flags === "number" ? flags & constants.O_ACCMODE : flags).toBe(
      typeof flags === "number" ? constants.O_RDONLY : "r",
    );
  });

  it("opens exactly the one computed path", async () => {
    const path = await write(`${record({ usage: FRESH_1H })}\n`);
    const openSpy = vi.fn(open);
    expect(await read(FRESH_TOKENS, undefined, { open: openSpy as typeof open })).toBe("1h");
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0]?.[0]).toBe(path);
  });

  it("ignores the cut first line of a large file's record window", async () => {
    const filler =
      `${record({ uuid: "22222222-2222-4222-8222-222222222222", id: "msg_0" })}\n`.repeat(3000);
    await write(`${filler}${record({ usage: FRESH_1H })}\n`);
    expect(await read(FRESH_TOKENS)).toBe("1h");
  });

  it("scans a session it joined mid-way once, then only the appended bytes", async () => {
    const padding = `${record({
      uuid: "22222222-2222-4222-8222-222222222222",
      id: "msg_pad",
      usage: { input_tokens: 1 },
    })}\n`.repeat(3000);
    // The session's only 1h write sits far outside the last 256 KB the record match reads.
    const head = `${earlier(ONE_HOUR_WRITE)}${padding}${record({ usage: CACHED })}\n`;
    const path = await write(head);
    expect(Buffer.byteLength(head)).toBeGreaterThan(512 * 1024);

    const first = recordingLines();
    const initial = await readOutcome(CACHED_TOKENS, undefined, { readLines: first.spy });
    expect(initial.result).toBe("1h");
    expect(initial.evidence).toEqual({
      offset: Buffer.byteLength(head),
      oneHourOnly: true,
      sawOneHourWrite: true,
    });
    expect(first.ranges).toEqual([{ from: 0, to: Buffer.byteLength(head) }]);

    const appended = `${record({
      uuid: "33333333-3333-4333-8333-333333333333",
      id: "msg_2",
      usage: { ...CACHED, cache_read_input_tokens: 200 },
    })}\n`;
    await appendFile(path, appended);
    const second = recordingLines();
    const next = await readClaudeObservedTtl(
      {
        directory,
        nativeSessionId: SID,
        nativeMessageId: "33333333-3333-4333-8333-333333333333",
        tokens: { input: 3, read: 200, write: 0 },
        evidence: initial.evidence,
        env: env(),
        home: "unused",
      },
      { readLines: second.spy },
    );
    expect(next.result).toBe("1h");
    // The evidence resumes exactly where it stopped, so a later step never rescans the file.
    expect(second.ranges).toEqual([
      { from: Buffer.byteLength(head), to: Buffer.byteLength(head) + Buffer.byteLength(appended) },
    ]);
    expect(next.evidence.offset).toBe(Buffer.byteLength(head) + Buffer.byteLength(appended));
  });

  it("classifies only complete records and keeps a partial tail for the retry", async () => {
    const complete = earlier(ONE_HOUR_WRITE);
    const target = record({ usage: FRESH_1H });
    const path = await write(`${complete}${target.slice(0, 40)}`);
    const first = await readOutcome(FRESH_TOKENS);
    expect(first.result).toBe("retry");
    expect(first.evidence).toEqual({
      offset: Buffer.byteLength(complete),
      oneHourOnly: true,
      sawOneHourWrite: true,
    });
    await appendFile(path, `${target.slice(40)}\n`);
    expect(await read(FRESH_TOKENS, first.evidence)).toBe("1h");
  });
});
