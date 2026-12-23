# Installing orca-seatalk — instructions for AI agents

You were asked to install orca-seatalk, which connects one of the user's Orca bots to a SeaTalk bot app, so people can message that bot from SeaTalk. Follow these steps in order. Every step says when it is done.

All the work is done by one command, `bin/orca-seatalk setup --json`, which you can run as often as you like: it keeps what is finished, does what is missing, and stops with a `wait` event when it needs the user. Your job is to run it, relay what it asks, and run it again.

## Rules

- **Never ask for, read, print or store the SeaTalk App Secret.** It goes only through `orca-seatalk secret set` (a hidden dialog or prompt that saves it in `~/.orca-seatalk/config.json`, mode 600). That file therefore holds the secret: never print it or show it to the user, and when a task needs another setting changed there, change only that key (for example with a short script) without reading `seatalk.appSecret`. If the user pastes it into the chat anyway, do not reuse it: tell them to rotate it on open.seatalk.io and enter the new one in the dialog.
- **Keep access closed.** Allow only the people the user names (by default just the user). Do not set `dmPolicy` or `groupPolicy` to `open`, and do not enable groups unless the user asks.
- Run only `bin/orca-seatalk` from the checkout, `git`, and the `orca` CLI. Do not run `npm install` or other scripts: the checkout already contains the built program (`dist/orca-seatalk.mjs`) and runs on Orca's built-in runtime.
- Relay every `wait` event's `say` to the user in their language, without leaving out steps, and wait for their answer before continuing.

## 1. Check the prerequisites

- macOS, or Windows (see [On Windows](#on-windows) for what differs), with Orca installed and running: `orca status` reports the runtime ready. If not, ask the user to start Orca (or run `orca open`).
- At least one Orca bot: `orca bot list`. If there is none, ask the user to create one in Orca first.
- `git`.

Done when `orca status` and `orca bot list` both work.

## 2. Get the code

```sh
git clone <the repository URL you were given> ~/.orca-seatalk/app
```

If `~/.orca-seatalk/app` already exists and is a clone of the same repository, update it instead: `git -C ~/.orca-seatalk/app pull --ff-only`. Do not use another location unless the user asks: the service and the bot's tool point at this path, so it must stay put and contain no spaces.

Done when `~/.orca-seatalk/app/bin/orca-seatalk version` prints a version.

## 3. Run setup until it finishes

On Windows, run `setup --json` for both installation and updates. Omit `--no-service` so setup can ask about sign-in startup.

```sh
~/.orca-seatalk/app/bin/orca-seatalk setup --json [--bot "<bot name>"] [--app-id <id>] [--allow <email>]...
```

Pass what you already know; leave out what you don't. Each output line is one JSON event:

| Event | Meaning | What you do |
|---|---|---|
| `{"event":"step", "step", "status", "detail"}` | A step is done or skipped | Nothing |
| `{"event":"warn", "step", "detail", "fix"}` | Works, but should be fixed | Mention it; apply `fix` if it is safe |
| `{"event":"wait", "step", "who", "say", "then"}` | Needs the user (`who: human`) or an answer (`who: input`) | Tell the user `say`, get what is needed, then do `then` |
| `{"event":"error", "step", "code", "reason", "agent_fix"}` | Failed | Apply `agent_fix`, then run setup again |
| `{"event":"result", "ok", "waiting", "detail"}` | Last line | `ok: true` means done |

Exit code: `0` done, `3` waiting on someone, `1` error.

The waits you will meet:

- **`bot`** — which Orca bot should answer. Ask the user, then rerun with `--bot "<name>"`.
- **`seatalk-app`** — the user creates or opens a bot app on open.seatalk.io; relay all of `say` (it lists the capabilities, event delivery and permissions to enable). Ask for the **App ID only**, then rerun with `--app-id <id>`.
- **`access`** — who may message the bot. Ask for the user's company email (and anyone else they name), then rerun with `--allow <email>` once per person.
- **`secret`** — run `~/.orca-seatalk/app/bin/orca-seatalk secret set` yourself. With no terminal attached it opens a macOS dialog on the user's screen: tell the user to paste the App Secret (open.seatalk.io › Basic Info & Credentials) there and press Save. The command checks the secret with SeaTalk before saving it, and waits up to 10 minutes. If you are on another machine than the user's screen, ask the user to run that command in their own terminal instead (in Claude Code: `! ~/.orca-seatalk/app/bin/orca-seatalk secret set`).
- **`autostart`** (Windows) — ask “Start Orca SeaTalk automatically when you sign in to Windows?” Offer **Yes (default)** first and **No** second. Wait for the answer, then rerun `setup --json` with `--allow-autostart` for Yes or `--no-autostart` for No. This applies to upgrades from older versions too. Both choices start the connector now.
- **`service`** (macOS) — another connector is already running (often one the user started by hand). Ask whether to stop it; with a yes, rerun with `--replace-running`.

Done when setup prints `{"event":"result","ok":true,...}` and exits 0. The bot now has its `seatalk` tool. On macOS, launchd starts the connector. On Windows, [create the fallback shortcut](#first-windows-install) before verification.

## 4. Verify

```sh
~/.orca-seatalk/app/bin/orca-seatalk doctor --json
```

Done when it prints `"ok":true`. Then ask the user to:

1. On open.seatalk.io, in Event Callback, press **Re-verify** if the portal asks (the connector is connected now).
2. Send the SeaTalk bot a direct message from an allowed account, and check that the Orca bot answers.

## 5. Report to the user

Tell them, briefly: which Orca bot answers on SeaTalk, who may message it, and that anyone allowed can make the bot act on this computer with the user's permissions. Mention how to update and remove it (below).

On macOS, mention that the connector starts at login and logs to `~/.orca-seatalk/logs/connector.log`. On Windows, report the verified startup setting in the user's language:

- **Enabled** — the connector is running and starts at Windows sign-in. Open Orca as usual.
- **Disabled** — the connector is running. After restarting the computer, open Orca and double-click **Orca SeaTalk** on the desktop. Keep that window open.

## Later tasks

- **Update:** `git -C ~/.orca-seatalk/app pull --ff-only && ~/.orca-seatalk/app/bin/orca-seatalk setup --json`. On either platform, setup restarts the connector, which interrupts a turn in progress.
- **Allow more people:** rerun setup with `--allow <email>` for each new person.
- **Enable a group** (only when the user asks): add the bot to the SeaTalk group; have someone @mention the bot there; read the group id from the log line `"msg":"message refused"` (`groupId`). In `~/.orca-seatalk/config.json` set `access.groupPolicy` to `"allowlist"`, add the id to `access.groupAllowFrom`, and list who may use the bot there in `access.groupSenderAllowFrom` (emails). Then rerun setup to restart the service.
- **Check health:** `~/.orca-seatalk/app/bin/orca-seatalk doctor`.
- **Remove:** `~/.orca-seatalk/app/bin/orca-seatalk uninstall` stops the service and removes the bot's tool, keeping the config. Add `--purge` to also delete `~/.orca-seatalk` (except the checkout), config and App Secret included.

## On Windows

The steps are the same, with these differences:

- **Commands:** use `%USERPROFILE%\.orca-seatalk\app\bin\orca-seatalk.cmd` wherever this guide says `~/.orca-seatalk/app/bin/orca-seatalk` (in PowerShell: `& "$env:USERPROFILE\.orca-seatalk\app\bin\orca-seatalk.cmd"`). Clone into `%USERPROFILE%\.orca-seatalk\app`. The launcher finds Orca in `%LOCALAPPDATA%\Programs\Orca` or `%ProgramFiles%\Orca`; if Orca is elsewhere, set `ORCA_BIN` to its `resources\bin\orca.exe`.
- **`secret`:** there is no dialog. Ask the user to run `orca-seatalk.cmd secret set` in their own terminal (in Claude Code: `! %USERPROFILE%\.orca-seatalk\app\bin\orca-seatalk.cmd secret set`); it asks for the secret in a hidden prompt.
- Run `setup --json` after cloning or pulling, when no turn is in progress. Handle any `autostart` wait as in step 3. Respect saved choices on subsequent updates.
- **Log:** `%USERPROFILE%\.orca-seatalk\logs\connector.log`.
- **Remove:** `uninstall` is not automated on Windows yet; it prints the manual steps.

### First Windows install

After setup succeeds, create the shortcut if missing, including on upgrades. Run this in PowerShell as the installing user. Adjust the launcher path for a custom checkout. Setup already started the connector, so leave the shortcut closed.

```powershell
$launcher = Join-Path $env:USERPROFILE '.orca-seatalk\app\bin\orca-seatalk.cmd'
$link = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Orca SeaTalk.lnk'
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath = $launcher
$shortcut.Arguments = 'start'
$shortcut.WorkingDirectory = Split-Path $launcher
$shortcut.Save()
```

Allow a few seconds for startup, then run `doctor --json` as in step 4. Confirm that the service check reports a running connector. Check that the startup setting matches the user’s choice. If the process exits, check the connector log before retrying.
