# opencode-discord-rpc

Discord Rich Presence for [OpenCode](https://opencode.ai/) — show your current session in your Discord profile.

Single-file CommonJS plugin (like [GSD](https://github.com/saivarshithm/gsd)). No `npm install` needed — just drop `discord-rpc.js` into your OpenCode plugins folder.

## Install (30 seconds)

### 1. Get a Discord Client ID (one-time)

Discord requires every Rich Presence integration to register a free application:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "OpenCode RPC")
3. Go to **General Information** → copy the **Client ID**

### 2. Set the Client ID (one-time)

**Windows (PowerShell):**
```powershell
setx DISCORD_CLIENT_ID "YOUR_CLIENT_ID"
```
Restart your terminal after running this.

**macOS / Linux:**
```bash
export DISCORD_CLIENT_ID="YOUR_CLIENT_ID"
```
Add it to your `~/.bashrc` or `~/.zshrc` to make it permanent.

### 3. Install the plugin

Copy `discord-rpc.js` to your OpenCode plugins folder:

```powershell
# Windows
Copy-Item discord-rpc.js "$HOME\.config\opencode\plugins\discord-rpc.js"
```

```bash
# macOS / Linux
cp discord-rpc.js ~/.config/opencode/plugins/discord-rpc.js
```

### 4. Enable it in your config

Add to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "./plugins/discord-rpc.js"
  ]
}
```

Or use the example config: copy `opencode.jsonc.example` to `~/.config/opencode/opencode.jsonc`.

### 5. Reload OpenCode

Run `/reload` in OpenCode.

That's it. Your Discord profile will now show your OpenCode session status.

## Usage

Run `/discord-rpc setup` inside OpenCode for a quick setup reminder.

## Presence states

| OpenCode state | Discord shows |
|---|---|
| No session | "OpenCode" |
| Idle | "Idling in OpenCode" |
| Executing | "Working in OpenCode" |
| Tool running | "Using bash" / "Using edit" etc. |
| Waiting for input | "Waiting for input" |

## Uninstall

Remove `./plugins/discord-rpc.js` from your `opencode.jsonc` plugins list and run `/reload`.

## How it works

Connects to Discord's local IPC pipe and sends Rich Presence updates based on OpenCode session events (created, execution started/stopped, tool called, permission asked, etc.). Automatically reconnects if Discord isn't running.

## License

[MIT](LICENSE)
