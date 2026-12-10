# opencord

Discord Rich Presence for OpenCode — show your current session in your Discord profile.

Single-file CommonJS plugin. No `npm install` needed — just drop `opencord.js` into your OpenCode plugins folder.

## Install

### 1. Get a Discord Client ID (one-time)

Discord requires every Rich Presence integration to register a free application:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "OpenCode RPC")
3. Go to **General Information** → copy the **Client ID** (a number like `123456789012345678`)

### 2. Install the plugin

Copy `opencord.js` to your OpenCode plugins folder:

```powershell
# Windows
Copy-Item opencord.js "$HOME\.config\opencode\plugins\opencord.js"
```

```bash
# macOS / Linux
cp opencord.js ~/.config/opencode/plugins/opencord.js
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
| `/opencord status` | Check if Rich Presence is configured and connected |
| `/opencord enable` | Connect to Discord |
| `/opencord disable` | Disconnect from Discord |
| `/opencord test` | Send a test activity to Discord |

## Presence states

| OpenCode state | Discord shows |
|---|---|
| No session | "OpenCode" |
| Idle | "Idling in OpenCode" |
| Executing | "Working in OpenCode" |
| Tool running | "Using bash" / "Using edit" etc. |
| Waiting for input | "Waiting for input" |

## Uninstall

Remove `opencord.js` from `~/.config/opencode/plugins/` and run `/reload`.

## How it works

Connects to Discord's local IPC pipe and sends Rich Presence updates based on OpenCode session events (created, execution started/stopped, tool called, permission asked, etc.). Automatically reconnects if Discord isn't running.

## License

MIT
