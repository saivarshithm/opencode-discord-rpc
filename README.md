# opencord

Discord Rich Presence for AI coding tools — show your current session in your Discord profile.

Single-file CommonJS plugin. No `npm install` needed.

## Install

### Release build — no app, no Client ID

Release builds carry the project-owned Discord identity, injected at build time. You do not create a Discord application and never enter an ID.

1. Download `opencord.js` and `VERSION` from the latest release.
2. Copy them into your OpenCode plugins folder:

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

3. Run `/reload` in OpenCode.

That's the whole install. `/opencord status` should show `identity: build-injected` and, once Discord answers, `handshake: ready`.

> **Release gate:** publishing a build that carries the shared identity is blocked until Discord confirms this distribution model in writing (GATE-01). The release workflow refuses to run until the repository variable `OPENCORD_RELEASE_CLEARED=true` is set after that confirmation is recorded. Until then, use the source-build path below for local use.

> **For maintainers:** end users never create an application, but the project itself needs one. Create a single Discord application named **Opencord** once, store its Application ID as the `OPENCORD_APP_ID` repository secret, and every release gets it injected at build time. This is the same model VS Code, osu!, and PreMiD use.

### Source / engineering build

The repository source intentionally contains no Application ID. If you run directly from source, use your own test app:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "Opencord")
3. **General Information** → copy the **Application ID** (not the Client Secret)
4. In OpenCode run `/opencord setup <YourApplicationID>`, or set `OPENCORD_CLIENT_ID` before starting OpenCode.

No logo, bot, or Rich Presence toggle is needed. `/opencord setup` is an engineering override, not the normal install path.

### Building a release

The build step injects the project identity into the artifact while keeping it out of the open-source source tree:

```bash
OPENCORD_APP_ID=<application-id> npm run build   # writes dist/opencord.js + dist/VERSION
```

```powershell
$env:OPENCORD_APP_ID="<application-id>"; npm run build
```

In CI, store it as the `OPENCORD_APP_ID` repository secret. Pushing a `v*` tag runs `.github/workflows/release.yml`, tests, builds, verifies the placeholder is gone, and attaches the artifacts to the release. Never commit the ID or `dist/`.

### Host branding (maintainer, once)

The unified app can show a different logo per host while keeping one application ID. Upload each host image to the app:

1. Open the Opencord application → **Rich Presence** → **Art Assets**
2. Upload a 512×512 PNG named `host_opencode` (the asset name is what `large_image` references)
3. Add future hosts as `host_claude`, `host_gemini`, `host_codex`, `host_antigravity`

Asset names are case-sensitive and can take a few minutes to become available. The plugin handles the gap automatically: if Discord rejects the image, it retries without it and reports `host image: disabled` instead of breaking presence. No new Discord application is needed for a new host — one app, many host images.

## Commands

| Command | Description |
|---|---|
| `/opencord setup <ClientID>` | Engineering override for source builds; ignored when a build identity exists |
| `/opencord status` | Show identity source and each delivery stage: host event, endpoint, handshake, activity ack, visibility |
| `/opencord enable` | Connect to Discord |
| `/opencord disable` | Disconnect and clear presence |
| `/opencord test` | Send a test activity and report Discord's nonce-matched acknowledgement (visibility is separate) |

## Status output

`/opencord status` reports each stage independently instead of collapsing everything into "connected":

```
Opencord: ✅ identity ready
identity: build-injected (ID: 123456789012345678)
host image: enabled (host_opencode)
host event observed: session.tool.called @ 12:05:04 PM
local core: running
Discord endpoint: \\.\pipe\discord-ipc-0
handshake: ready
activity: acked @ 12:05:04 PM
visibility: unverified
```

- **identity** — `build-injected` (release), `environment override` (`OPENCORD_CLIENT_ID`), or `local override` (source build `/opencord setup`).
- **host image** — `enabled` when Discord accepts the host logo; `disabled` when the asset is missing or was rejected, with the text-only fallback active.
- **host event observed** — the last OpenCode lifecycle event Opencord saw.
- **local core** — the plugin process itself is running.
- **Discord endpoint** — the IPC pipe Discord is listening on.
- **handshake** — `pending` until Discord sends `READY`; never inferred from a socket write.
- **activity** — `pending`, `acked`, `rejected`, or `clearing`. `acked` means Discord echoed the nonce.
- **visibility** — always `unverified`: acknowledgement proves Discord accepted the payload, not that it rendered on your profile.

An acknowledgement is not proof of rendering. Only your own profile view is visibility evidence.

## Presence states

Discord shows the application name as the heading, the host logo as the large image, then these two lines:

| OpenCode state | Discord shows |
|---|---|
| No session | Idle — OpenCode |
| Idle | Idle — OpenCode · <session title> |
| Executing | Working — OpenCode · <session title> |
| Tool running | Using bash / Using edit / … — OpenCode · <session title> |
| Waiting for input | Waiting for input — OpenCode · <session title> |

The heading stays **Opencord** and the large image is the host logo (`host_opencode`), so each supported AI tool looks distinct while one application ID serves them all. Only the session title, host label, and current tool name are sent. Prompts, filenames, file paths, and file contents are never sent.

## Troubleshooting

- **`identity: not configured` in a source build** — the source carries no identity. Run `/opencord setup <YourApplicationID>` or set `OPENCORD_CLIENT_ID`. Release builds should never show this.
- **`/opencord status` shows `handshake: pending`** — Discord accepted the local connection but has not sent `READY`. This is common when several OpenCode windows/servers are open: each process opens its own Discord connection, and Discord can delay a new handshake while others are active. Close extra OpenCode windows; Opencord waits 20s and then retries. The single-owner daemon in the roadmap removes this contention.
- **`activity: rejected`** — Discord returned an error; the message appears under `last rejection`. `/opencord test` reproduces it with a known payload.
- **`host image: disabled` / no logo on your profile** — the `host_opencode` asset is missing or still propagating. Upload it under **Rich Presence → Art Assets** in the Discord app, wait a few minutes, then `/opencord enable`. Presence keeps working without the logo in the meantime.
- **Discord stays closed / restarts** — Opencord reconnects automatically with exponential backoff.
- **Activity not visible on your profile** — make sure Discord's **Activity Status** setting is enabled (User Settings → Activity Privacy).

## Development

```bash
npm test
```

The suite uses a fake Discord pipe and never touches the real Discord client. It covers handshake → `READY`, split/partial frames, nonce-correlated `SET_ACTIVITY` acks, rejected activities, clearing presence, the privacy allowlist, identity precedence, and release-build injection. `OPENCORD_IPC_PATH` can point the client at a specific pipe for harness testing.

## Uninstall

Remove `opencord.js` (and `VERSION`) from `~/.config/opencode/plugins/` and run `/reload`.

## How it works

Resolves one Discord identity — environment override → build-injected project identity → stored local override — connects to Discord's local IPC pipe, waits for Discord's `READY` dispatch, then sends `SET_ACTIVITY` frames and waits for the nonce-matched acknowledgement before reporting success. Only an allowlist of fields (`details`, `state`, `timestamps.start`, and optional asset keys) can reach Discord. Connection status reflects the real protocol state, not just an open socket. Automatically reconnects if Discord isn't running.

## License

MIT
