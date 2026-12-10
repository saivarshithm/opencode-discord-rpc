# opencode-discord-rpc

Discord Rich Presence for [OpenCode](https://opencode.ai/) — show your current session in your Discord profile.

Single-file CommonJS plugin (like [GSD](https://github.com/saivarshithm/gsd)). No `npm install` needed — just drop `discord-rpc.js` into your OpenCode plugins folder.

## Install (30 seconds)

### 1. Get a Discord Client ID (one-time)

Discord requires every Rich Presence integration to register a free application:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "OpenCode RPC")
3. Go to **General Information** → copy the **Client ID** (a number like `123456789012345678`)

### 2. Install the plugin

Copy `discord-rpc.js` to your OpenCode plugins folder:

```powershell
# Windows
Copy-Item discord-rpc.js "$HOME\.config\opencode\plugins\discord-rpc.js"
```

```bash
# macOS / Linux
cp discord-rpc.js ~/.config/opencode/plugins/discord-rpc.js
```

### 3. Reload OpenCode

Run `/reload` in OpenCode.

### 4. Set up your Client ID inside OpenCode (no env vars!)

Run inside OpenCode:

```
/discord-rpc setup <YourClientID>
```

Example:

```
/discord-rpc setup 123456789012345678
```

Your Client ID is stored in OpenCode's durable storage — set once, works forever. No `setx`, no `export`, no config editing needed.

## Commands

| Command | Description |
|---|---|
| `/discord-rpc setup <ClientID>` | Configure your Discord Client ID and connect |
| `/discord-rpc status` | Check if Rich Presence is configured and connected |
| `/discord-rpc enable` | Connect to Discord |
| `/discord-rpc disable` | Disconnect from Discord |

## Presence states

| OpenCode state | Discord shows |
|---|---|
| No session | "OpenCode" |
| Idle | "Idling in OpenCode" |
| Executing | "Working in OpenCode" |
| Tool running | "Using bash" / "Using edit" etc. |
| Waiting for input | "Waiting for input" |

## Uninstall

Remove `discord-rpc.js` from `~/.config/opencode/plugins/` and run `/reload`.

## How it works

Connects to Discord's local IPC pipe and sends Rich Presence updates based on OpenCode session events (created, execution started/stopped, tool called, permission asked, etc.). Automatically reconnects if Discord isn't running.

## License

[MIT](LICENSE)
