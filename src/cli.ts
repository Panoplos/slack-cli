#!/usr/bin/env bun

import {
  CliError,
  type SlackRecord,
  authTest,
  call,
  humanSize,
  loadToken,
  paginate,
  readConfig,
  rememberApp,
  parseRange,
  readJsonSource,
  resolveChannel,
  resolveToken,
  saveToken,
  shareFiles,
  table,
  uploadFile,
  userNames,
} from "./api.ts";

type FlagValue = string | true;
export type Flags = Map<string, FlagValue>;

const BOOLEAN_FLAGS = new Set(["attachments", "all", "yes", "help"]);
const OPTIONAL_VALUE_FLAGS = new Set(["json"]);

const HELP = `slack — a small Slack CLI

usage:
  slack auth --app <app-id>                         store a token in the macOS keychain
  slack auth list [--json]                          show the stored apps and which one is default
  slack channels list [--all] [--limit <n>] [--json]
  slack users list [--all] [--limit <n>] [--json]
  slack message read --channel <id|#name> [--range <time|ids>] [--attachments] [--limit <n>] [--json]
  slack message send --channel <id|#name> [text] [--json <inline json|@file.json>] [--thread <ts>]
  slack message edit --channel <id|#name> --message <ts> "new text"
  slack message delete [--channel <id|#name>] --message <ts> [--yes]

global:
  --app <app-id>    use the token stored for this app instead of the last one
  --json            print the raw Slack payload (on "send" it takes the payload instead)

range:
  24h, 7d, 2026-12-01, 2026-12-01..2026-12-05, 1712345678.123456..1712345999.000000
  a single value means "everything since then"; omitted means the newest messages
`;

export function parseArgs(argv: string[]): { words: string[]; flags: Flags } {
  const words: string[] = [];
  const flags: Flags = new Map();

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--") || arg === "--") {
      if (arg.startsWith("-") && arg.length > 1) throw new CliError(`unknown flag ${arg}`);
      words.push(arg);
      continue;
    }

    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);

    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, inline ?? true);
      continue;
    }
    if (OPTIONAL_VALUE_FLAGS.has(name)) {
      const next = argv[index + 1];
      if (inline !== undefined) flags.set(name, inline);
      else if (next !== undefined && !next.startsWith("--")) flags.set(name, argv[++index]);
      else flags.set(name, true);
      continue;
    }

    const value = inline ?? argv[++index];
    if (value === undefined) throw new CliError(`--${name} needs a value`);
    flags.set(name, value);
  }

  return { words, flags };
}

function textFlag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined || value === true) return undefined;
  return value;
}

function requireFlag(flags: Flags, name: string): string {
  const value = textFlag(flags, name);
  if (!value) throw new CliError(`--${name} is required`);
  return value;
}

function wantsJson(flags: Flags): boolean {
  const value = flags.get("json");
  return value === true || typeof value === "string";
}

function limitFlag(flags: Flags, fallback: number): number {
  const raw = textFlag(flags, "limit");
  if (raw === undefined) return fallback;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 0) throw new CliError("--limit wants a whole number (0 = all)");
  return limit;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function promptToken(label: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();

  const result = Bun.spawnSync({
    cmd: [
      "/bin/bash",
      "-c",
      `printf '%s' ${JSON.stringify(label)} >&2; IFS= read -rs token; printf '\\n' >&2; printf '%s' "$token"`,
    ],
    stdin: "inherit",
    stderr: "inherit",
  });
  return result.stdout.toString().trim();
}

async function ask(question: string): Promise<string> {
  process.stderr.write(question);
  const reader = Bun.stdin.stream().getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value ?? new Uint8Array()).trim();
}

const RECOMMENDED_SCOPES = [
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "users:read",
  "chat:write",
  "files:read",
  "files:write",
];

async function cmdAuth(flags: Flags): Promise<void> {
  const app = requireFlag(flags, "app");
  const label = (await loadToken(app))
    ? `token for ${app} (Enter to keep the stored one): `
    : `token for ${app}: `;

  const typed = await promptToken(label);
  const token = typed || (await loadToken(app)) || "";
  if (!token) throw new CliError("no token given");
  if (!/^xox[abprs]-/.test(token)) {
    throw new CliError("that does not look like a Slack token (xoxp-…, xoxb-…, xoxa-, xoxr-, xoxs-)");
  }

  const { info, scopes } = await authTest(token);
  await saveToken(app, token);
  await rememberApp({ app, team: textOf(info.team), identity: textOf(info.user) });

  console.log(`stored token for ${app} in the macOS keychain`);
  console.log(`  workspace  ${info.team ?? "?"} (${info.team_id ?? "?"})`);
  console.log(`  identity   ${info.user ?? "?"} (${info.user_id ?? "?"})`);
  if (info.bot_id) console.log(`  bot        ${info.bot_id}`);
  if (scopes.length) console.log(`  scopes     ${scopes.join(", ")}`);

  const missing = RECOMMENDED_SCOPES.filter((scope) => !scopes.includes(scope));
  if (missing.length) console.log(`  missing    ${missing.join(", ")}`);
}

async function cmdAuthList(flags: Flags): Promise<void> {
  const config = await readConfig();
  const known = config.apps ?? [];
  // A config written before this list existed only names the default app.
  if (config.app && !known.some((entry) => entry.app === config.app)) {
    known.unshift({ app: config.app });
  }

  if (!known.length) {
    console.log("no stored tokens — run `slack auth --app <app-id>`");
    return;
  }

  const apps = [];
  for (const entry of known) {
    const token = await loadToken(entry.app);
    apps.push({
      app: entry.app,
      team: entry.team ?? null,
      identity: entry.identity ?? null,
      kind: token ? tokenKind(token) : null,
      token: Boolean(token),
      default: entry.app === config.app,
    });
  }

  if (wantsJson(flags)) return printJson({ apps });
  console.log(
    table(
      ["", "app", "kind", "workspace", "identity"],
      apps.map((entry) => [
        entry.default ? "*" : "",
        entry.app,
        entry.token ? entry.kind ?? "token" : "missing",
        entry.team ?? "?",
        entry.identity ?? "?",
      ]),
    ),
  );
  console.log("\n* = default when --app is omitted");
}

function tokenKind(token: string): string {
  if (token.startsWith("xoxb-")) return "bot";
  if (token.startsWith("xoxp-")) return "user";
  return "other";
}

/** Slack payload values are unknown; a missing label stays missing. */
function textOf(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}
function channelName(channel: SlackRecord, users: Map<string, string>): string {
  if (channel.is_im && channel.user) return `@${users.get(String(channel.user)) ?? channel.user}`;
  return String(channel.name ?? channel.id ?? "");
}

function channelType(channel: SlackRecord): string {
  if (channel.is_im) return "im";
  if (channel.is_mpim) return "group-dm";
  if (channel.is_private) return "private";
  return "public";
}

async function cmdChannelsList(token: string, flags: Flags): Promise<void> {
  const channels = await paginate<SlackRecord>(
    "conversations.list",
    token,
    {
      types: "public_channel,private_channel,mpim,im",
      exclude_archived: !flags.has("all"),
    },
    "channels",
    limitFlag(flags, 200),
  );

  const users = channels.some((channel) => channel.is_im)
    ? await userNames(token).catch(() => new Map<string, string>())
    : new Map<string, string>();

  const rows = channels
    .map((channel) => [
      String(channel.id ?? ""),
      channelType(channel),
      channelName(channel, users),
      channel.is_archived ? "archived" : String(channel.num_members ?? ""),
    ])
    .sort((left, right) => left[2].localeCompare(right[2]));

  if (wantsJson(flags)) return printJson(channels);
  if (!rows.length) return console.log("no channels");
  console.log(table(["ID", "TYPE", "NAME", "MEMBERS"], rows));
}

async function cmdUsersList(token: string, flags: Flags): Promise<void> {
  const members = await paginate<SlackRecord>(
    "users.list",
    token,
    {},
    "members",
    limitFlag(flags, 200),
  );

  const visible = flags.has("all")
    ? members
    : members.filter((member) => !member.deleted);

  const rows = visible
    .map((member) => {
      const profile = (member.profile ?? {}) as SlackRecord;
      return [
        String(member.id ?? ""),
        (profile.display_name as string) || String(member.name ?? ""),
        (profile.real_name as string) || String(member.real_name ?? ""),
        (profile.email as string) || "",
        member.is_bot ? "bot" : member.deleted ? "deactivated" : "",
      ];
    })
    .sort((left, right) => left[2].localeCompare(right[2]));

  if (wantsJson(flags)) return printJson(visible);
  if (!rows.length) return console.log("no users");
  console.log(table(["ID", "NAME", "REAL NAME", "EMAIL", "FLAGS"], rows));
}

function formatMessage(
  message: SlackRecord,
  users: Map<string, string>,
  withAttachments: boolean,
): string {
  const stamp = new Date(Number(message.ts) * 1000).toLocaleString();
  const who = message.user
    ? `@${users.get(String(message.user)) ?? message.user}`
    : message.bot_id
      ? `bot:${message.bot_id}`
      : "unknown";
  const head = `${stamp}  ${who}`;
  const text = String(message.text ?? "").replace(/\r/g, "");
  const body = text ? text.replace(/\n/g, `\n${" ".repeat(head.length + 2)}`) : "(no text)";
  const lines = [`${head}  ${body}`];

  if (withAttachments) {
    const files = (message.files as SlackRecord[] | undefined) ?? [];
    for (const file of files) {
      const size = humanSize(Number(file.size ?? 0));
      lines.push(`${" ".repeat(head.length + 2)}📎 ${file.name ?? file.title ?? file.id} (${size}) ${file.url_private ?? file.permalink ?? ""}`.trimEnd());
    }
    const attachments = (message.attachments as SlackRecord[] | undefined) ?? [];
    for (const attachment of attachments) {
      const title = attachment.title ?? attachment.fallback ?? "";
      const value = attachment.text ?? attachment.pretext ?? "";
      lines.push(`${" ".repeat(head.length + 2)}🧷 ${[title, value].filter(Boolean).join(": ")}`.trimEnd());
    }
  }

  return lines.join("\n");
}

async function cmdMessageRead(token: string, flags: Flags): Promise<void> {
  const channel = await resolveChannel(token, requireFlag(flags, "channel"));
  const range = parseRange(textFlag(flags, "range"));
  const limit = limitFlag(flags, 100);

  const messages = await paginate<SlackRecord>(
    "conversations.history",
    token,
    { channel, inclusive: true, ...range },
    "messages",
    limit,
  );

  if (wantsJson(flags)) return printJson(messages);
  if (!messages.length) return console.log("no messages in range");

  const users = await userNames(token).catch(() => new Map<string, string>());
  const withAttachments = flags.has("attachments");
  const chronological = [...messages].reverse();
  console.log(chronological.map((message) => formatMessage(message, users, withAttachments)).join("\n\n"));
}

async function cmdMessageSend(token: string, flags: Flags, words: string[]): Promise<void> {
  const channel = await resolveChannel(token, requireFlag(flags, "channel"));
  const json = flags.get("json");
  const payload = typeof json === "string" ? await readJsonSource(json) : {};

  const text = words.join(" ").trim();
  if (text) payload.text = text;

  const thread = textFlag(flags, "thread");
  if (thread) payload.thread_ts = thread;

  const files = Array.isArray(payload.files) ? (payload.files as unknown[]).map(String) : [];
  delete payload.files;
  payload.channel = channel;

  const hasText = typeof payload.text === "string" && payload.text.length > 0;
  const hasBlocks = Array.isArray(payload.blocks) && payload.blocks.length > 0;
  if (!hasText && !hasBlocks && files.length === 0) {
    throw new CliError("nothing to send: pass text, a JSON body, or files in --json");
  }

  if (files.length === 0) {
    const result = await call("chat.postMessage", token, payload);
    if (wantsJson(flags)) return printJson(result);
    return console.log(`sent to ${result.channel ?? channel} as ${result.ts ?? "?"}`);
  }

  const fileIds: string[] = [];
  for (const path of files) fileIds.push(await uploadFile(token, path));

  if (hasText && !hasBlocks) {
    const shared = await shareFiles(token, fileIds, {
      channel_id: channel,
      initial_comment: String(payload.text),
      ...(thread ? { thread_ts: thread } : {}),
    });
    if (wantsJson(flags)) return printJson(shared);
    return console.log(`sent ${fileIds.length} file(s) to ${channel}`);
  }

  await shareFiles(token, fileIds, { channel_id: channel, ...(thread ? { thread_ts: thread } : {}) });
  if (!hasText && !hasBlocks) {
    if (wantsJson(flags)) return printJson({ files: fileIds, channel });
    return console.log(`sent ${fileIds.length} file(s) to ${channel}`);
  }
  const result = await call("chat.postMessage", token, payload);
  if (wantsJson(flags)) return printJson(result);
  console.log(`sent ${fileIds.length} file(s) and a message to ${result.channel ?? channel}`);
}

async function cmdMessageEdit(token: string, flags: Flags, words: string[]): Promise<void> {
  const channel = await resolveChannel(token, requireFlag(flags, "channel"));
  const ts = requireFlag(flags, "message");
  const text = words.join(" ").trim();
  if (!text) throw new CliError("nothing to set: pass the new text");

  const result = await call("chat.update", token, { channel, ts, text });
  if (wantsJson(flags)) return printJson(result);
  console.log(`edited ${result.ts ?? ts} in ${result.channel ?? channel}`);
}

async function previewMessage(token: string, channel: string, ts: string): Promise<string> {
  try {
    const replies = await call<{ messages?: SlackRecord[] }>("conversations.replies", token, {
      channel,
      ts,
      limit: 1,
    });
    const message = replies.messages?.[0];
    if (!message) return `message ${ts}`;
    return formatMessage(message, await userNames(token).catch(() => new Map<string, string>()), true);
  } catch {
    return `message ${ts}`;
  }
}

async function cmdMessageDelete(token: string, flags: Flags): Promise<void> {
  const channelFlag = textFlag(flags, "channel");
  const channel = channelFlag ? await resolveChannel(token, channelFlag) : undefined;
  const ts = requireFlag(flags, "message");

  if (!flags.has("yes")) {
    if (!process.stdin.isTTY) throw new CliError("not a terminal — pass --yes to delete without asking");
    if (channel) process.stderr.write(`${await previewMessage(token, channel, ts)}\n`);
    const answer = await ask(`delete ${ts} in ${channel ?? "its channel"}? [y/N] `);
    if (!/^y(es)?$/i.test(answer)) {
      console.log("cancelled");
      process.exitCode = 1;
      return;
    }
  }

  const result = await call("chat.delete", token, { ts, ...(channel ? { channel } : {}) });
  if (wantsJson(flags)) return printJson(result);
  console.log(`deleted ${result.ts ?? ts} in ${result.channel ?? channel ?? "?"}`);
}

async function main(argv: string[]): Promise<void> {
  const { words, flags } = parseArgs(argv);
  const [group, action, ...rest] = words;

  if (!group || group === "help" || flags.has("help")) {
    console.log(HELP);
    return;
  }

  if (group === "auth") return action === "list" ? cmdAuthList(flags) : cmdAuth(flags);

  const known =
    (group === "channels" && action === "list") ||
    (group === "users" && action === "list") ||
    (group === "message" && ["read", "send", "edit", "delete"].includes(action ?? ""));
  if (!known) throw new CliError(`unknown command "${words.join(" ")}" — run \`slack --help\``);

  const { token } = await resolveToken(textFlag(flags, "app"));
  if (group === "channels") return cmdChannelsList(token, flags);
  if (group === "users") return cmdUsersList(token, flags);

  switch (action) {
    case "read":
      return cmdMessageRead(token, flags);
    case "send":
      return cmdMessageSend(token, flags, rest);
    case "edit":
      return cmdMessageEdit(token, flags, rest);
    default:
      return cmdMessageDelete(token, flags);
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
