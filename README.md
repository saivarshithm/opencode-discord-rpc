# opencode-discord-rpc

[Discord Rich Presence](https://discord.com/developers/docs/rich-presence/how-to) for [OpenCode](https://opencode.ai/). Show your current OpenCode session directly in your Discord profile — just like the popular VS Code Discord RPC extensions.

| OpenCode state | Discord activity |
|---|---|
| No active session | "OpenCode" |
| Idle | "Idling in OpenCode" |
| Executing | "Working in OpenCode" |
| Tool running | "Using <tool name>" (e.g. "Using bash") |
| Waiting for permission/input | "Waiting for input" |

Your session title appears as the activity state whenever a session is active.

## Why a Discord Client ID is required

Discord **requires** every Rich Presence integration to be registered as a Discord application with a Client ID. This is a Discord platform rule — not something this plugin or OpenCode can bypass.

Even the popular VS Code "Discord RPC" extensions require you to create your own Discord app and paste in a Client ID. There's no way to make it "just work" with only the Discord desktop app installed.

Creating an application is free and takes about 2 minutes:

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications)
2. Click **New Application** → give it a name (e.g. "OpenCode RPC")
3. Go to **General Information** → copy the **Client ID**
4. (Optional) Go to **Rich Presence → Art Assets** and upload an image named `opencode` so your activity shows a custom logo
5. Paste the Client ID into your OpenCode config (see Installation)

You only need to do this once.

## Installation

Open your global OpenCode config at `~/.config/opencode/opencode.jsonc` and add the plugin:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-discord-rpc",
      "options": {
        "clientId": "YOUR_DISCORD_CLIENT_ID"
      }
    }
  ]
}
```

Alternatively, set the Client ID via environment variable instead of config options:

```bash
export DISCORD_CLIENT_ID=YOUR_DISCORD_CLIENT_ID
```

Then reload OpenCode:

```
/reload
```

### Installing directly from GitHub

```jsonc
{
  "plugins": [
    "https://github.com/opencode-community/opencode-discord-rpc"
  ]
}
```

Or install the npm package:

```jsonc
{
  "plugins": ["opencode-discord-rpc"]
}
```

## Configuration

| Option | Env var | Description |
|---|---|---|
| `clientId` | `DISCORD_CLIENT_ID` | Your Discord application Client ID (required) |

Plugin options take precedence over the environment variable.

## How it works

1. The plugin connects to Discord's local IPC pipe (Windows: `\\.\pipe\discord-ipc-0`, macOS/Linux: `~/.../discord-ipc-0`)
2. It subscribes to OpenCode's session events (created, execution started/stopped, tool called, permission asked, etc.)
3. It maps those events to Discord Rich Presence activities and keeps your status in sync
4. If Discord isn't running, the plugin silently retries in the background until it is

## Uninstalling

Remove the plugin entry from your `opencode.jsonc` and run `/reload`.

## Developing

```bash
git clone https://github.com/opencode-community/opencode-discord-rpc.git
cd opencode-discord-rpc
npm install
npm test        # syntax check
npm publish     # publish to npm
```

## License

[MIT](LICENSE)

## Docs

Full documentation website: **[opencode-community.github.io/opencode-discord-rpc](https://opencode-community.github.io/opencode-discord-rpc)**
