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
| `/opencord status` | Check configuration and whether Discord has verified the connection (READY) |
| `/opencord enable` | Connect to Discord |
| `/opencord disable` | Disconnect and clear presence |
| `/opencord test` | Send a test activity and wait for Discord's acknowledgement |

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

- **`/opencord status` says "socket connected, waiting for READY"** — Discord accepted the local connection but did not complete the handshake. Restart the Discord desktop app, then run `/opencord status` again.
- **Discord stays closed / restarts** — Opencord reconnects automatically with exponential backoff.
- **Activity not visible on your profile** — make sure Discord's **Activity Status** setting is enabled (User Settings → Activity Privacy).

## Uninstall

Remove `opencord.js` (and `VERSION`) from `~/.config/opencode/plugins/` and run `/reload`.

## How it works

Connects to Discord's local IPC pipe, waits for Discord's `READY` dispatch, then sends `SET_ACTIVITY` frames and waits for the nonce-matched acknowledgement before reporting success. Connection status reflects the real protocol state, not just an open socket. Automatically reconnects if Discord isn't running.

## License

MIT
