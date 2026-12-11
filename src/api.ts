/**
 * Slack Web API transport, macOS keychain storage, and the parsing helpers the
 * CLI keeps pure so they can be tested without a network.
 */

export const KEYCHAIN_SERVICE = "slack-cli";
const API_BASE = "https://slack.com/api";

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

export type SlackRecord = Record<string, unknown>;

export interface SlackEnvelope {
  ok: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  response_metadata?: { next_cursor?: string };
}

export interface CallOptions {
  form?: boolean;
  retries?: number;
}

function toForm(params: SlackRecord): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    form.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  return form;
}

function hintFor(error: string | undefined, needed?: string): string {
  switch (error) {
    case "invalid_auth":
    case "not_authed":
    case "token_revoked":
    case "account_inactive":
    case "invalid_token":
      return "run `slack auth --app <app-id>` with a fresh token";
    case "missing_scope":
      return needed
        ? `add the ${needed} scope to the app, reinstall it, then re-run slack auth`
        : "the token lacks the scope this call needs";
    case "not_in_channel":
      return "the bot is not in that channel; invite it, or use a user token (xoxp-)";
    case "channel_not_found":
      return "look the id up with `slack channels list`";
    case "message_not_found":
      return "look the message ts up with `slack message read`";
    case "is_archived":
      return "that channel is archived";
    case "ratelimited":
      return "wait a minute and retry";
    default:
      return "";
  }
}

/** POST a Slack Web API method and return the JSON payload, throwing on ok:false. */
export async function call<T extends object = SlackRecord>(
  method: string,
  token: string,
  params: SlackRecord = {},
  options: CallOptions = {},
): Promise<T & SlackEnvelope> {
  const body = options.form ? toForm(params) : JSON.stringify(params);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": options.form
      ? "application/x-www-form-urlencoded"
      : "application/json; charset=utf-8",
  };
  const retries = options.retries ?? 2;

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API_BASE}/${method}`, { method: "POST", headers, body });

    if (response.status === 429 && attempt < retries) {
      const wait = Number(response.headers.get("retry-after") ?? "1");
      process.stderr.write(`rate limited on ${method}, retrying in ${wait}s\n`);
      await Bun.sleep(wait * 1000);
      continue;
    }

    const text = await response.text();
    let payload: SlackEnvelope;
    try {
      payload = JSON.parse(text) as SlackEnvelope;
    } catch {
      throw new CliError(`${method} returned ${response.status}: ${text.slice(0, 300)}`);
    }
    if (!payload.ok) {
      const hint = hintFor(payload.error, payload.needed);
      throw new CliError(
        `${method} failed: ${payload.error ?? `HTTP ${response.status}`}${hint ? ` — ${hint}` : ""}`,
      );
    }
    return payload as T & SlackEnvelope;
  }
}

/** Collect pages until the cursor runs out or `limit` records are in hand (0 = all). */
export async function paginate<T>(
  method: string,
  token: string,
  params: SlackRecord,
  key: string,
  limit = 200,
): Promise<T[]> {
  const collected: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await call(method, token, {
      ...params,
      cursor,
      limit: Math.min(200, limit || 200),
    });
    const batch = (page[key] as T[] | undefined) ?? [];
    collected.push(...batch);
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor && (limit === 0 || collected.length < limit));
  return limit > 0 ? collected.slice(0, limit) : collected;
}

/** auth.test, keeping the granted scopes that ride along in a response header. */
export async function authTest(
  token: string,
): Promise<{ info: SlackRecord; scopes: string[] }> {
  const response = await fetch(`${API_BASE}/auth.test`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  const scopes = (response.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  const text = await response.text();
  let payload: SlackEnvelope & SlackRecord;
  try {
    payload = JSON.parse(text) as SlackEnvelope & SlackRecord;
  } catch {
    throw new CliError(`auth.test returned ${response.status}: ${text.slice(0, 300)}`);
  }
  if (!payload.ok) {
    const hint = hintFor(payload.error);
    throw new CliError(`token rejected: ${payload.error}${hint ? ` — ${hint}` : ""}`);
  }
  return { info: payload, scopes };
}

/* ------------------------------------------------------------------ secrets */

export async function saveToken(appId: string, token: string): Promise<void> {
  await Bun.secrets.set({ service: KEYCHAIN_SERVICE, name: appId, value: token });
}

export async function loadToken(appId: string): Promise<string | null> {
  return (await Bun.secrets.get({ service: KEYCHAIN_SERVICE, name: appId })) ?? null;
}

export async function deleteToken(appId: string): Promise<void> {
  await Bun.secrets.delete({ service: KEYCHAIN_SERVICE, name: appId });
}

const configPath = (): string =>
  `${process.env.XDG_CONFIG_HOME ?? `${process.env.HOME}/.config`}/slack-cli/config.json`;

export interface StoredApp {
  app: string;
  team?: string;
  identity?: string;
}

export interface Config {
  app?: string;
  apps?: StoredApp[];
}

export async function readConfig(): Promise<Config> {
  try {
    return (await Bun.file(configPath()).json()) as Config;
  } catch {
    return {};
  }
}

export async function writeConfig(config: Config): Promise<void> {
  const path = configPath();
  await Bun.write(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** The keychain cannot be listed, so `auth list` remembers app ids and labels here. */
export async function rememberApp(entry: StoredApp): Promise<void> {
  const config = await readConfig();
  const apps = (config.apps ?? []).filter((item) => item.app !== entry.app);
  apps.push(entry);
  await writeConfig({ ...config, app: entry.app, apps });
}

/** --app wins, then SLACK_TOKEN, then whichever app was last authenticated. */
export async function resolveToken(appFlag?: string): Promise<{ token: string; app?: string }> {
  if (appFlag) {
    const token = await loadToken(appFlag);
    if (!token) throw new CliError(`no token stored for ${appFlag} — run \`slack auth --app ${appFlag}\``);
    return { token, app: appFlag };
  }
  if (process.env.SLACK_TOKEN) return { token: process.env.SLACK_TOKEN };
  const { app } = await readConfig();
  if (app) {
    const token = await loadToken(app);
    if (token) return { token, app };
  }
  throw new CliError("no token — run `slack auth --app <app-id>` or set SLACK_TOKEN");
}

/* ------------------------------------------------------------------- ranges */

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

export function toTs(ms: number): string {
  return (ms / 1000).toFixed(6);
}

/** One side of a range: "now", "24h", "2026-12-01", "2026-12-01T09:00:00Z", or a Slack ts. */
export function parseInstant(input: string, now: number): number {
  const text = input.trim();
  if (!text || text === "now") return now;

  const relative = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/.exec(text);
  if (relative) return now - Number(relative[1]) * UNIT_SECONDS[relative[2]] * 1000;

  // Slack ids are seconds with microseconds; keep the fraction, ms would truncate it.
  if (/^\d{9,}(?:\.\d+)?$/.test(text)) return Number(text) * 1000;

  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) return parsed;

  throw new CliError(
    `cannot read time "${input}" — try 24h, 2026-12-01, 2026-12-01..2026-12-05, or two message ts`,
  );
}

/**
 * --range accepts one instant (everything since) or two separated by "..":
 *   7d | 2026-12-01 | 2026-11-01..2026-12-01 | 1712345678.123456..1712345999.000000
 */
export function parseRange(input: string | undefined, now = Date.now()): { oldest?: string; latest?: string } {
  if (input === undefined) return {};
  const text = input.trim();
  if (!text || text === "all") return {};

  const parts = text.split(/\s*\.\.\s*/);
  if (parts.length === 2) {
    return { oldest: toTs(parseInstant(parts[0], now)), latest: toTs(parseInstant(parts[1], now)) };
  }
  if (parts.length > 2) throw new CliError(`--range wants at most two sides, got "${input}"`);

  const dashPair = /^(\d{9,}(?:\.\d+)?)-(\d{9,}(?:\.\d+)?)$/.exec(text);
  if (dashPair) {
    return { oldest: toTs(Number(dashPair[1]) * 1000), latest: toTs(Number(dashPair[2]) * 1000) };
  }

  return { oldest: toTs(parseInstant(text, now)) };
}

/* ------------------------------------------------------------------ payloads */

/** --json takes inline JSON, @file.json, or a bare path to a JSON file. */
export async function readJsonSource(arg: string): Promise<SlackRecord> {
  const text = arg.trim();
  let raw: string;

  if (text.startsWith("{") || text.startsWith("[")) {
    raw = text;
  } else {
    const path = text.startsWith("@") ? text.slice(1) : text;
    const file = Bun.file(path);
    if (!(await file.exists())) throw new CliError(`no such JSON file: ${path}`);
    raw = await file.text();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(`invalid JSON: ${(error as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("the JSON payload must be an object");
  }
  return parsed as SlackRecord;
}

/* ------------------------------------------------------------------ uploads */

export async function uploadFile(token: string, path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new CliError(`no such file: ${path}`);
  const filename = path.split("/").pop() ?? path;

  const ticket = await call<{ upload_url: string; file_id: string }>(
    "files.getUploadURLExternal",
    token,
    { filename, length: file.size },
    { form: true },
  );

  const body = new FormData();
  body.append("filename", file, filename);
  const response = await fetch(ticket.upload_url, { method: "POST", body });
  if (!response.ok) {
    throw new CliError(`upload failed for ${path}: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  return ticket.file_id;
}

export async function shareFiles(
  token: string,
  fileIds: string[],
  share: { channel_id: string; initial_comment?: string; thread_ts?: string },
): Promise<SlackRecord> {
  return call(
    "files.completeUploadExternal",
    token,
    { files: fileIds.map((id) => ({ id })), ...share },
    { form: true },
  );
}

/* ---------------------------------------------------------------- channels */

export function isChannelId(value: string): boolean {
  return /^[CGD][A-Z0-9]{6,}$/.test(value);
}

const userCache = new Map<string, Map<string, string>>();

/** id → display name, so output says who instead of U08ABCDEF. */
export async function userNames(token: string): Promise<Map<string, string>> {
  const cached = userCache.get(token);
  if (cached) return cached;

  const members = await paginate<SlackRecord>("users.list", token, {}, "members", 0);
  const names = new Map<string, string>();
  for (const member of members) {
    const profile = (member.profile ?? {}) as SlackRecord;
    const name =
      (profile.display_name as string) ||
      (profile.real_name as string) ||
      (member.real_name as string) ||
      (member.name as string) ||
      String(member.id);
    names.set(String(member.id), name);
  }
  userCache.set(token, names);
  return names;
}

/** Accepts a channel id, "#name" or "name". */
export async function resolveChannel(token: string, value: string): Promise<string> {
  if (isChannelId(value)) return value;
  const name = value.replace(/^#/, "");

  const channels = await paginate<SlackRecord>(
    "conversations.list",
    token,
    { types: "public_channel,private_channel", exclude_archived: true },
    "channels",
    0,
  );
  const hit = channels.find(
    (channel) => channel.name === name || channel.name_normalized === name,
  );
  if (!hit) throw new CliError(`no channel named #${name} — run \`slack channels list\``);
  return String(hit.id);
}

/* ------------------------------------------------------------------ display */

export function humanSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  const units = ["B", "KB", "MB", "GB"];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** power;
  return `${Math.round(value * 10) / 10}${units[power]}`;
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const line = (cells: string[]): string =>
    cells.map((cell, index) => (cell ?? "").padEnd(widths[index])).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}
