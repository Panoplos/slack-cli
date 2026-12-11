import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CliError,
  call,
  humanSize,
  isChannelId,
  parseInstant,
  parseRange,
  readConfig,
  readJsonSource,
  rememberApp,
  table,
  toTs,
} from "../src/api.ts";
import { COMMAND_HELP, HELP, helpFor, parseArgs } from "../src/cli.ts";

const NOON = Date.parse("2026-12-11T12:00:00Z");

describe("parseRange", () => {
  test("an omitted range means the newest messages", () => {
    expect(parseRange(undefined)).toEqual({});
    expect(parseRange("all")).toEqual({});
  });

  test("a relative duration starts that long ago", () => {
    expect(parseRange("24h", NOON)).toEqual({ oldest: toTs(NOON - 86_400_000) });
    expect(parseRange("30m", NOON).oldest).toBe(toTs(NOON - 1_800_000));
  });

  test("two ISO dates become oldest and latest", () => {
    expect(parseRange("2026-11-01..2026-12-01", NOON)).toEqual({
      oldest: toTs(Date.parse("2026-11-01T00:00:00Z")),
      latest: toTs(Date.parse("2026-12-01T00:00:00Z")),
    });
  });

  test("two Slack message ids are accepted with .. or a dash", () => {
    const expected = { oldest: "1712345678.123456", latest: "1712345999.000000" };
    expect(parseRange("1712345678.123456..1712345999.000000", NOON)).toEqual(expected);
    expect(parseRange("1712345678.123456-1712345999.000000", NOON)).toEqual(expected);
  });

  test("a single instant is the start of the window", () => {
    expect(parseRange("2026-12-01", NOON)).toEqual({ oldest: toTs(Date.parse("2026-12-01T00:00:00Z")) });
  });

  test("nonsense is refused with the accepted forms", () => {
    expect(() => parseRange("last tuesday", NOON)).toThrow(CliError);
    expect(() => parseRange("a..b..c", NOON)).toThrow(/at most two sides/);
  });

  test("now and bare durations resolve from the injected clock", () => {
    expect(parseInstant("now", NOON)).toBe(NOON);
    expect(parseInstant("1w", NOON)).toBe(NOON - 604_800_000);
  });
});

describe("readJsonSource", () => {
  test("inline JSON is parsed", async () => {
    expect(await readJsonSource('{"blocks":[{"type":"divider"}]}')).toEqual({
      blocks: [{ type: "divider" }],
    });
  });

  test("a bare path and an @path both read the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slack-cli-"));
    const path = join(dir, "payload.json");
    await Bun.write(path, '{"text":"from a file","files":["/tmp/a.png"]}');
    try {
      const expected = { text: "from a file", files: ["/tmp/a.png"] };
      expect(await readJsonSource(path)).toEqual(expected);
      expect(await readJsonSource(`@${path}`)).toEqual(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bad input fails loudly", async () => {
    await expect(readJsonSource("{not json}")).rejects.toThrow(CliError);
    await expect(readJsonSource("@/nope/missing.json")).rejects.toThrow(/no such JSON file/);
    await expect(readJsonSource("[1,2]")).rejects.toThrow(/must be an object/);
  });
});

describe("parseArgs", () => {
  test("text stays positional and flags take values", () => {
    const { words, flags } = parseArgs(["message", "send", "--channel", "C123", "hello", "there"]);
    expect(words).toEqual(["message", "send", "hello", "there"]);
    expect(flags.get("channel")).toBe("C123");
  });

  test("--json takes a payload when one follows and is a boolean otherwise", () => {
    expect(parseArgs(["channels", "list", "--json"]).flags.get("json")).toBe(true);
    expect(parseArgs(["message", "send", "--json", '{"text":"x"}']).flags.get("json")).toBe(
      '{"text":"x"}',
    );
    expect(parseArgs(["message", "read", "--json", "--channel", "C1"]).flags.get("json")).toBe(true);
  });

  test("--flag=value works and a valueless value flag is an error", () => {
    expect(parseArgs(["users", "list", "--limit=5"]).flags.get("limit")).toBe("5");
    expect(() => parseArgs(["users", "list", "--limit"])).toThrow(/needs a value/);
  });
});

describe("helpers", () => {
  test("channel ids are told apart from names", () => {
    expect(isChannelId("C08ABCDEF12")).toBe(true);
    expect(isChannelId("#general")).toBe(false);
    expect(isChannelId("general")).toBe(false);
  });

  test("sizes read like a person wrote them", () => {
    expect(humanSize(512)).toBe("512B");
    expect(humanSize(1536)).toBe("1.5KB");
    expect(humanSize(5 * 1024 * 1024)).toBe("5MB");
  });

  test("the table pads every column", () => {
    const rendered = table(["ID", "NAME"], [["C1", "general"], ["C22", "random"]]);
    expect(rendered.split("\n")).toEqual(["ID   NAME", "C1   general", "C22  random"]);
  });
});

describe("auth list", () => {
  test("each authenticated app is remembered once and becomes the default", async () => {
    const home = await mkdtemp(join(tmpdir(), "slack-cli-test-"));
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = home;
    try {
      await rememberApp({ app: "A1", team: "Genba", identity: "makoto" });
      await rememberApp({ app: "A2", team: "Other", identity: "jake" });
      await rememberApp({ app: "A1", team: "Genba Labs", identity: "makoto" });

      const config = await readConfig();
      expect(config.app).toBe("A1");
      expect(config.apps).toEqual([
        { app: "A2", team: "Other", identity: "jake" },
        { app: "A1", team: "Genba Labs", identity: "makoto" },
      ]);
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("help", () => {
  // Every command the top-level help lists must answer `slack <command> --help`.
  const documented = [...HELP.matchAll(/^ {2}slack ([a-z]+(?: (?:list|read|send|edit|delete))?)/gm)].map(
    (match) => match[1],
  );

  test("the top-level help lists commands", () => {
    expect(documented.length).toBeGreaterThan(5);
  });

  test("every listed command has its own detailed help", () => {
    for (const command of documented) {
      const text = COMMAND_HELP[command];
      expect(text, `no help for "${command}"`).toBeString();
      expect(text).toContain("usage:");
      expect(text).toContain(`slack ${command}`);
      expect(text).not.toContain("run \`slack --help\`");
    }
  });

  test("the longest command wins, and trailing words do not matter", () => {
    expect(helpFor(["message", "send", "hello"])).toBe(COMMAND_HELP["message send"]);
    expect(helpFor(["message", "delete", "--yes"])).toBe(COMMAND_HELP["message delete"]);
    expect(helpFor(["message"])).toBe(COMMAND_HELP.message);
    expect(helpFor(["auth", "list"])).toBe(COMMAND_HELP["auth list"]);
    expect(helpFor(["channels", "list"])).toBe(COMMAND_HELP["channels list"]);
    expect(helpFor(["frobnicate"])).toBeUndefined();
  });
});

describe("requests", () => {
  test("every call goes out form-encoded, so list params survive", async () => {
    const realFetch = globalThis.fetch;
    let seen: { url: string; headers: Record<string, string>; body: string } | undefined;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = {
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body ?? ""),
      };
      return new Response(JSON.stringify({ ok: true, channels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      await call("conversations.list", "xoxp-test", {
        types: "public_channel,private_channel",
        exclude_archived: true,
        cursor: undefined,
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen?.url).toBe("https://slack.com/api/conversations.list");
    expect(seen?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(seen?.body).toBe("types=public_channel%2Cprivate_channel&exclude_archived=true");
  });
});
