# opencord

Discord Rich Presence for OpenCode — show your current session in your Discord profile.

Single-file CommonJS plugin. No `npm install` needed — just drop `opencord.js` into your OpenCode plugins folder.

## Install

### 1. Get a Discord Client ID (one-time)

Discord requires every Rich Presence integration to register a free application:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "OpenCode RPC")
3. Go to **General Information** → copy the **Client ID** (a number like `123456789012345678`)

You do **not** need to upload a logo, add a bot, or enable any Rich Presence toggle.

### 2. Install the plugin

Copy `opencord.js` (and `VERSION`) to your OpenCode plugins folder:

```powershell
# Windows
Copy-Item opencord.js "$HOME\.config\opencode\plugins\opencord.js"
Copy-Item VERSION "$HOME\.config\opencode\plugins\VERSION"
```

```bash
# macOS / Linux
cp opencord.js ~/.config/opencode/plugins/opencord.js
cp VERSION ~/.config/opencode/plugins/VERSION
```

### 3. Reload OpenCode

Run `/reload` in OpenCode.

### 4. Set up your Client ID inside OpenCode (no env vars!)

Run inside OpenCode:

```
/opencord setup <YourClientID>
```

Example:

```
/opencord setup 123456789012345678
```

Your Client ID is stored in OpenCode's durable storage — set once, works forever. No `setx`, no `export`, no config editing needed.

## Commands

| Command | Description |
|---|---|
| `/opencord setup <ClientID>` | Configure your Discord Client ID and connect |
| `/opencord status` | Show each stage separately: host event, endpoint, handshake, activity ack, visibility |
| `/opencord enable` | Connect to Discord |
| `/opencord disable` | Disconnect and clear presence |
| `/opencord test` | Send a test activity and report Discord's nonce-matched acknowledgement (visibility is separate) |

## Status output

`/opencord status` reports each stage independently instead of collapsing everything into "connected":

```
Opencord: ✅ Configured (ID: 123456789012345678)
host event observed: session.tool.called @ 12:05:04 PM
local core: running
Discord endpoint: \\.\pipe\discord-ipc-0
handshake: ready
activity: acked @ 12:05:04 PM
visibility: unverified
```

- **host event observed** — the last OpenCode lifecycle event Opencord saw.
- **local core** — the plugin process itself is running.
- **Discord endpoint** — the IPC pipe Discord is listening on.
- **handshake** — `pending` until Discord sends `READY`; never inferred from a socket write.
- **activity** — `pending`, `acked`, `rejected`, or `clearing`. `acked` means Discord echoed the nonce.
- **visibility** — always `unverified`: acknowledgement proves Discord accepted the payload, not that it rendered on your profile.

An acknowledgement is not proof of rendering. Only your own profile view is visibility evidence.

## Presence states

Discord shows the application name ("Opencord") as the heading, then these two lines:

| OpenCode state | Discord shows |
|---|---|
| No session | Idle — OpenCode |
| Idle | Idle — <session title> |
| Executing | Working — <session title> |
| Tool running | Using bash / Using edit / … — <session title> |
| Waiting for input | Waiting for input — <session title> |

Only the session title and current tool name are sent. Prompts, filenames, file paths, and file contents are never sent.

## Troubleshooting

- **`/opencord status` shows `handshake: pending`** — Discord accepted the local connection but has not sent `READY`. This is common when several OpenCode windows/servers are open: each process opens its own Discord connection, and Discord can delay a new handshake while others are active. Close extra OpenCode windows; Opencord waits 20s and then retries. The single-owner daemon in the roadmap removes this contention.
- **`/opencord status` shows `activity: rejected`** — Discord returned an error; the message is shown under `last rejection`. `/opencord test` reproduces it with a known payload.
- **Discord stays closed / restarts** — Opencord reconnects automatically with exponential backoff.
- **Activity not visible on your profile** — make sure Discord's **Activity Status** setting is enabled (User Settings → Activity Privacy).

## Development

Run the automated IPC tests (they use a fake Discord pipe and never touch the real Discord client):

```bash
npm test
```

The suite covers handshake → `READY`, split/partial frames, nonce-correlated `SET_ACTIVITY` acks, rejected activities, clearing presence, and the privacy allowlist. `OPENCORD_IPC_PATH` can point the client at a specific pipe for harness testing.

## Uninstall

Remove `opencord.js` (and `VERSION`) from `~/.config/opencode/plugins/` and run `/reload`.

## How it works

Connects to Discord's local IPC pipe, waits for Discord's `READY` dispatch, then sends `SET_ACTIVITY` frames and waits for the nonce-matched acknowledgement before reporting success. Only an allowlist of fields (`details`, `state`, `timestamps.start`, and optional asset keys) can reach Discord. Connection status reflects the real protocol state, not just an open socket. Automatically reconnects if Discord isn't running.

## License

MIT
