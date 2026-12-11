# slack-cli

A small Slack CLI for [bun](https://bun.sh). List channels and users, read a time window of a
channel with its files, send messages and files, edit and delete. The token lives in the macOS
keychain, never in a dotfile.

```sh
slack auth --app A0123456789        # paste the token, it goes into the keychain
slack channels list
slack users list
slack message read --channel C0123456789 --range 24h --attachments
slack message send --channel C0123456789 "standup in 5"
slack message edit --channel C0123456789 --message 1712345678.123456 "standup in 10"
slack message delete --message 1712345678.123456
```

## Install

```sh
git clone git@github.com:Panoplos/slack-cli.git
cd slack-cli
bun install
bun run build                                    # dist/slack, one self-contained binary
ln -sf "$PWD/dist/slack" ~/.local/bin/slack
```

`~/.local/bin` has to be on your `PATH`. To rebuild after pulling, run `bun run build` again — the
symlink keeps pointing at `dist/slack`.

Recompile after editing the source, or run `bun /path/to/slack-cli/src/cli.ts ...` to skip the build.

Requires bun 1.3 or newer to build, for `Bun.secrets`. The binary embeds it, so the `slack` on your
`PATH` needs no bun at runtime. macOS only, since the token goes to the login keychain.

## Getting a token

Create a Slack app at <https://api.slack.com/apps>, then either

- **user token** (`xoxp-`): OAuth & Permissions → User Token Scopes. Reads and writes as you, sees
  every channel you are in.
- **bot token** (`xoxb-`): Bot Token Scopes, and the bot has to be invited to the channel
  (`/invite @your-app`), otherwise calls fail with `not_in_channel`.

Scopes used by the commands:

| Scope | For |
| --- | --- |
| `channels:read`, `groups:read`, `im:read`, `mpim:read` | `channels list` |
| `users:read` | `users list`, names in `message read` |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | `message read` |
| `files:read` | `--attachments` |
| `chat:write` | `send`, `edit`, `delete` |
| `files:write` | files in `send` |

`slack auth` checks the token against `auth.test` before storing it and prints any recommended
scope the token is missing (email addresses in `users list` also need `users:read.email`).

## Commands

Every command answers `slack <command> --help` (or `-h`) with its own flags, columns, needed
scopes and examples. `slack --help` is the one-screen overview.

### slack auth --app \<app-id>

The app id is just the key the token is filed under. `auth` verifies the token, stores it in the
keychain, and remembers that app as the default, so later commands need no `--app`.

Reading the token: typed input is hidden when stdin is a terminal, so piped input also works:

```sh
op read 'op://Private/Slack/token' | slack auth --app A0123456789
```

`--app <app-id>` works on every command to pick a different stored token, and `SLACK_TOKEN` in the
environment overrides both.

### slack auth list

One row per stored app: kind (`user`/`bot`), the workspace and identity remembered from the last
`auth`, and `missing` when the keychain no longer has a token. `*` marks the app used when `--app`
is omitted. `--json` prints the same as data.

The list lives in `~/.config/slack-cli/config.json` because the keychain cannot be enumerated: an app
only shows up after `slack auth --app` has stored it once.

### slack channels list

`ID TYPE NAME MEMBERS`, sorted by name. Types are `public`, `private`, `group-dm`, `im` (shown as
`@person`). Archived channels and deactivated accounts are left out unless `--all` is given.
`--limit` caps the result (default 200, `0` = everything).

### slack users list

`ID NAME REAL NAME EMAIL FLAGS`, where FLAGS says `bot` or `deactivated`.

### slack message read --channel \<id|#name\>

```sh
slack message read --channel C0123456789 --range 24h --attachments
slack message read --channel '#incidents' --range 2026-12-01..2026-12-05
slack message read --channel C0123456789 --range 1712345678.123456..1712345999.000000 --json
```

`--range` accepts one instant, meaning "everything since then", or two separated by `..`:

| Range | Means |
| --- | --- |
| `24h`, `90m`, `7d`, `2w` | that long ago until now |
| `2026-12-01` | since midnight UTC on that date |
| `2026-12-01..2026-12-05` | between those two dates |
| `1712345678.123456..1712345999.000000` | between two message ts values |
| omitted | the newest messages, `--limit` of them (default 100) |

Messages print oldest first, one line each, with the user resolved to a name. `--attachments` adds
one line per file (`name (size) url_private`) and per legacy attachment. `url_private` needs the
same token, so `curl -H "Authorization: Bearer $TOKEN" "$url" -o file` downloads it.

### slack message send --channel \<id|#name\> [text] [--json \<payload\>]

`--json` takes inline JSON, a path to a JSON file, or `@path`. The object is passed to
`chat.postMessage` as-is, minus one key of its own:

- `files`: array of local paths, uploaded and shared with the message.

```sh
slack message send --channel C0123456789 "deploy is green"
slack message send --channel C0123456789 --json '{"text":"done","thread_ts":"1712345678.123456"}'
slack message send --channel C0123456789 --json ./payload.json
```

`payload.json`:

```json
{
  "text": "Q4 board pack",
  "files": ["/tmp/board-pack.pdf", "/tmp/cash-summary.png"]
}
```

Text plus files and no `blocks` is shared as one message (the text becomes the file comment). With
`blocks`, the files are shared first and the block message posted after. Files alone are fine too.
`--thread <ts>` replies in a thread. Files use Slack's current upload flow
(`files.getUploadURLExternal` → POST → `files.completeUploadExternal`), which replaced the retired
`files.upload`.

### slack message edit --channel \<id|#name\> --message \<ts\> "new text"

One message, one call to `chat.update`. Edits replace the whole text.

### slack message delete [--channel \<id|#name\>] --message \<ts\>

Shows the message and asks `[y/N]` before deleting. `--yes` skips the question, which is required
when stdin is not a terminal. `--channel` is optional for user tokens; bot tokens need it.

## Output

Every read command prints a table or plain lines for people and `--json` for scripts, which prints
the untouched Slack payload. Errors go to stderr as `error: ...` with a hint when Slack names a
cause, and exit 1.

## Where the token lives

`Bun.secrets` writes a generic password into the login keychain: service `slack-cli`, account
`<app-id>`. The default app id sits in `~/.config/slack-cli/config.json` (honours `XDG_CONFIG_HOME`).

```sh
security find-generic-password -s slack-cli -a A0123456789 -w     # print the token
security delete-generic-password -s slack-cli -a A0123456789      # forget it
```

Nothing else is stored, and no token is ever written to disk by this tool.

## Development

```sh
bun test
bunx tsc --noEmit
```

`src/api.ts` holds the transport, keychain and the pure parsing helpers; `src/cli.ts` holds argument
parsing and the commands. The tests cover range and payload parsing without touching the network.

## License

MIT
