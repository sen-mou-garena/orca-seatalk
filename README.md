# orca-seatalk

> **AI agents installing this:** follow [INSTALL.md](INSTALL.md). On **Windows (Early Beta)**, follow the [Windows setup and update instructions](INSTALL.md#on-windows).

A SeaTalk connector for [Orca](https://orca.dev) bots. People message your SeaTalk bot app (DM, group @mention, or thread) and an Orca bot on your computer answers. This project is modeled on [openclaw-seatalk](https://github.com/lf4096/openclaw-seatalk).

```
SeaTalk ──(WebSocket)──▶ orca-seatalk ──(orca CLI)──▶ Orca bot chat (codex / claude …)
   ▲                                   │   one bot chat per DM / group / thread
   └──────────── final reply ◀─────────┘
                                   orca-seatalk mcp ◀── seatalk_* tools the bot can call
```

## Why a sidecar

Orca's built-in connectors (Slack, GitHub, Linear) run through Orca Cloud, and Orca plugins have no network access, so there is no in-app way to add a chat connector. orca-seatalk is a small Node process on the same computer as Orca. It uses only the public `orca` CLI:

| Step | Orca command |
| --- | --- |
| Find the bot and its home folder | `orca bot list`, `~/.orca/bots/<slug>/bot.json` |
| Start a chat for a new SeaTalk conversation | `orca agent launch --worktree path:<bot home> --surface chat` |
| Hand the bot a message | `orca agent send orca_session_id:<chat> <text>` |
| Wait for the turn to end | `orca agent wait <request id>` |
| Read the reply | `orca agent read orca_session_id:<chat>` |

Orca treats any chat in a bot's home folder as one of that bot's chats. These chats show up in the bot's tab bar and in `orca bot chats`, and they get the bot's SOUL.md, memory, skills and tools.

## Features

- **DMs, group @mentions and threads.** Each DM, group or thread gets its own bot chat by default, and the chat persists across restarts. In a group thread, only messages that @mention the bot reach it (`behavior.threadRequireMention`), and they bring along what the thread said since the bot's last reply (`behavior.threadContext`).
- **No public URL needed.** The connector opens a WebSocket out to SeaTalk; that is the only delivery mode it supports.
- **Rich inbound content.** Images, files and videos, including the up to 9 images/videos of a captioned media message (`media_text`), are downloaded to `~/.orca-seatalk/media/` and handed to the bot as file paths. Quoted messages and forwarded chat history are resolved into the prompt as reference context.
- **Streaming replies.** The answer appears as a SeaTalk [streaming message](https://open.seatalk.io/docs/send-streaming-message). It shows the bot's progress (`⏳ running shell…`, and text as it is written), read from Orca every second, then settles on the final answer. Older SeaTalk clients (before 3.67) see only the final message. If SeaTalk refuses the stream, the reply goes out as ordinary messages.
- **Replies.** The final message is Markdown. In a group, the reply quotes the message it answers. Anything over 4000 characters continues in ordinary messages, split without breaking code blocks. The bot can answer `NO_REPLY` to stay silent.
- **Typing indicator** while the bot works. If the bot waits on its owner in Orca (a permission or a question), the asker is told.
- **Turn handling.** Messages from one conversation are debounced into a single turn, and turns run one at a time per conversation, with at most 4 at once. In a DM, a message sent while the bot is still working is steered into the running turn (`orca agent send --now`), and one answer covers both. In a group, it waits and becomes the next turn, so one person's message never changes what the bot is doing for someone else.
- **Access control.** DMs are allow-listed by default and groups are off.
- **MCP tools for the bot:** `seatalk_send_message`, `seatalk_send_file`, `seatalk_get_message`, `seatalk_thread_history`, `seatalk_group_history`, `seatalk_group_info`, `seatalk_group_list`, `seatalk_lookup_employees`.

## Prerequisites

1. **Orca** is installed and running on this computer, and has at least one bot (`orca bot list`). The bot's agent must support Orca chats; Codex and Claude do.
2. **Nothing else to install.** `bin/orca-seatalk` runs the prebuilt `dist/orca-seatalk.mjs` on Orca's built-in runtime; Orca.app must be in /Applications or ~/Applications. On **Windows (Early Beta)**, `bin\orca-seatalk.cmd` does the same with Orca.exe; see [INSTALL.md](INSTALL.md#on-windows).
3. **A SeaTalk bot app** on the [SeaTalk Open Platform](https://open.seatalk.io/):
   - Note the **App ID** and **App Secret** from Basic Info & Credentials. The secret goes in through `orca-seatalk secret set`, never through chat.
   - Enable the Bot capability and set its status to **Online**.
   - In Event Callback, set the delivery method to **WebSocket**. The connector must be running before the portal's "Re-verify" passes.
   - Enable these permissions:
     - Send Message to Bot User
     - Set Typing Status in Private Chat / in Group Chat
     - Get Chat History, Get Group Info and Get Joined Group Chat List (group context and tools)
     - Get Thread by Thread ID, in Private Chat and in groups (thread tools)
     - Get Employee Code with Email (email targets in tools)

## Install

Easiest: give your coding agent (Codex, Claude Code, …) this repository's URL and ask it to install it; it follows [INSTALL.md](INSTALL.md). To install manually on macOS:

```bash
git clone <this repo> ~/.orca-seatalk/app
~/.orca-seatalk/app/bin/orca-seatalk setup --bot "<bot name>" --app-id <app id> --allow you@example.com
~/.orca-seatalk/app/bin/orca-seatalk secret set     # asks for the App Secret, saves it in the config file
~/.orca-seatalk/app/bin/orca-seatalk setup          # finishes: starts the service, adds the bot's tools
~/.orca-seatalk/app/bin/orca-seatalk doctor         # checks everything
```

`setup` can be run any number of times. It writes `~/.orca-seatalk/config.json` and gives the bot the `seatalk` MCP tool. Anything only you can do is reported as a step to take, and `--json` prints those as events for an agent. Update with `git pull --ff-only` and `setup` again; remove with `orca-seatalk uninstall [--purge]`. Orca itself must be running; `orca serve service install` keeps a headless Orca runtime up.

On macOS, `setup` installs the launchd agent `dev.orca-seatalk`. It starts at login, restarts if it exits, and logs to `~/.orca-seatalk/logs/connector.log`.

### Windows (Early Beta)

On first install or when upgrading from a shortcut-only version, `setup` asks whether to start the connector when you sign in to Windows. Press **Enter** for **Yes** (default) or type **N** for **No**. Both choices start the connector in the background now. Later updates remember your choice.

- **Yes** — the connector starts at sign-in and waits for Orca to be ready. Open Orca as usual.
- **No** — after restarting your computer, open Orca and double-click **Orca SeaTalk** on your desktop. Keep the shortcut's console window open.

To change your choice, run `orca-seatalk.cmd setup --allow-autostart` or `orca-seatalk.cmd setup --no-autostart`. If the connector exits, use the desktop shortcut to restart it.

Your coding agent creates the shortcut during installation. Installing by hand? Use the [Windows commands](INSTALL.md#on-windows). Create a desktop shortcut named **Orca SeaTalk** with this target (adjust the path if you cloned elsewhere):

```text
"%USERPROFILE%\.orca-seatalk\app\bin\orca-seatalk.cmd" start
```

To verify the installation, run `orca-seatalk.cmd doctor`.

## Configure

`setup` covers the usual settings. For the rest, edit `~/.orca-seatalk/config.json` and restart the connector. Run `setup` again on either platform.

Everything, App Secret included, lives in that one file (mode 0600); `orca-seatalk secret set` writes the secret there after SeaTalk accepts it. See [`config.example.json`](config.example.json) for every option.

| Key | Default | Meaning |
| --- | --- | --- |
| `orca.bot` | (required) | Bot name or id, as shown by `orca bot list` |
| `orca.sessions` | `per-conversation` | `per-conversation`: one bot chat per DM, group or thread. `home`: everything goes to the bot's Home Chat |
| `access.dmPolicy` | `allowlist` | `allowlist`, `open` or `disabled` |
| `access.allowFrom` | `[]` | Employee codes or emails. `"*"` allows everyone |
| `access.groupPolicy` | `disabled` | `disabled`, `allowlist` (uses `groupAllowFrom` group ids) or `open` |
| `access.groupSenderAllowFrom` | `[]` | If non-empty, only these senders may ask in groups |
| `access.denyReply` | `null` | Text sent to a refused DM sender. `null` stays silent |
| `behavior.threadSessions` | `true` | A thread gets its own bot chat |
| `behavior.groupReplyInThread` | `false` | Answer a group @mention in a thread under it |
| `behavior.groupQuoteReply` | `true` | In a group, the reply quotes the message it answers (SeaTalk supports quoting in groups only) |
| `behavior.threadRequireMention` | `true` | In a group thread, answer only messages that @mention the bot; off passes every thread message to the bot |
| `behavior.threadContext` | `true` | With `threadRequireMention`, an @mention in a group thread brings the thread's messages since the bot's last reply as reference context (needs Get Thread by Thread ID in groups) |
| `behavior.debounceMs` | `1500` | Messages sent within this window become one turn |
| `behavior.steerDm` | `true` | In DMs, steer a message sent mid-turn into the running turn instead of queueing it (groups always queue; off when `orca.sessions` is `home`) |
| `behavior.typingIndicator` / `typingMaxSec` | `true` / `300` | SeaTalk typing status while the bot works |
| `behavior.statusReplies` | `true` | Tell the asker about failures, timeouts, or waiting on the owner |
| `behavior.streaming` | `true` | Reply with a SeaTalk streaming message that fills in while the bot works |
| `behavior.streamPollMs` | `1000` | How often the bot's progress is read from Orca while streaming |

## Run

On macOS, the service runs `orca-seatalk start` for you. To run it in the foreground instead (after `orca-seatalk uninstall`, so only one connector uses the app):

```bash
~/.orca-seatalk/app/bin/orca-seatalk start
```

Logs are JSON lines on stderr. Set `ORCA_SEATALK_LOG_LEVEL=debug` to also log every `orca` call.

### The bot's SeaTalk tools

`setup` adds them (`orca bot tools add "<checkout>/bin/orca-seatalk mcp" --name seatalk`). Each prompt tells the bot the current conversation's `to` and `threadId` values. With them the bot can post later (reminders, scheduled runs), send files it produced (`seatalk_send_file`), read the rest of a thread, or message someone else allowed to reach it.

### Sessions

```bash
orca-seatalk sessions                    # conversation -> bot chat
orca-seatalk sessions reset dm:12345     # next message starts a fresh chat
orca-seatalk sessions reset --all
```

If a chat is deleted in Orca, the connector starts a new one on the next message. Switching `orca.bot` forgets all mappings.

## Security

The Orca bot runs **on your computer with your agent's permissions**. Anyone allowed to reach it from SeaTalk can ask it to read files or run commands. The connector:

- is closed by default: DMs are allow-listed and groups are disabled. It logs a warning when access is `open`.
- tells the bot in every new chat that SeaTalk askers are not its owner, and that it should not reveal secrets or take destructive actions on their word.
- marks quoted and forwarded content as reference-only.
- downloads media only over https from `seatalk.mediaAllowHosts`, and stores it with mode 0600.
- keeps the App Secret only in `~/.orca-seatalk/config.json`, at mode 0600.
- authenticates its WebSocket to SeaTalk with the app's credentials when it registers.

Orca's own approval prompts still apply. If the bot needs permission, the SeaTalk asker is told it is waiting on the owner.

## Differences from openclaw-seatalk

- Progress is streamed by reading the Orca chat about once a second, not token by token, because the `orca` CLI has no token stream.
- No interactive cards or pairing flow. Access is configured by allow-lists.
- One SeaTalk app per process. Run several processes, each with its own `ORCA_SEATALK_HOME`, for several apps or bots.
- WebSocket delivery only: no webhook or relay mode.

## Development

```bash
npm install
npm test                 # unit tests (node --test, TypeScript run directly by Node)
npm run typecheck
npm run bundle           # rebuilds dist/orca-seatalk.mjs, which is committed so checkouts run without npm
npm run verify           # typecheck + tests + check that the committed bundle matches the sources
node src/cli.ts <command> # run from source
node scripts/smoke-bridge.ts "<bot name>" "Reply with exactly: pong"
                         # end-to-end against your local Orca bot, with a stub SeaTalk client
```
