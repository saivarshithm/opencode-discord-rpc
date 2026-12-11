# opencord

Discord Rich Presence for AI coding tools — show your current session in your Discord profile.

Single-file CommonJS plugin. No `npm install`, no Discord application, no Client ID entry in release builds.

## How it works

Opencord separates the host from the Discord connection:

```
OpenCode plugin (adapter)
      │  allowlisted lifecycle events over a local endpoint
      ▼
one Opencord core  ── owns the only Discord IPC connection
      │
      ▼
Discord desktop Rich Presence
```

- The first adapter promotes itself to the core owner inside its host process. Later adapters connect to it over a per-user named pipe (Windows) or unix socket (macOS/Linux). The core refuses to double-listen, so there is exactly one Discord IPC owner.
- If the owner exits, another running adapter promotes itself and reconnects.
- Sessions from several windows are arbitrated deterministically: waiting-for-input outranks a running tool, which outranks a working turn, which outranks idle; ties break by older session, then fixed host order, then session ID. Reordered, duplicate, or stale events cannot move a session backwards.
- The adapter sends a session identifier only over local IPC so events can be correlated; the Discord payload is limited to the host label, optional session title, current tool/state, and host image. Prompts, transcript data, filenames, paths, tool arguments/results, and file contents are never sent.

## Install

### Release build — no app, no Client ID

Release builds carry the project-owned Discord identity, injected at build time. You do not create a Discord application and never enter an ID.

1. Download `opencord.js` from the latest release.
2. Install it into the detected OpenCode config:

```bash
node opencord.js install
```

The installer writes the OpenCode plugin and a local hook runner under `~/.opencord/`, then merges hooks only into detected host configs. Repair is repeatable and uninstall removes only Opencord-owned entries. It never bypasses host trust or policy.

3. Reload each detected host. In Codex, review the new hook definitions with `/hooks` before trusting them.

`/opencord status` should show `identity: build-injected` and, once Discord answers, `handshake: ready`. Hook configuration installed is not the same as host support verified or activity visibly rendered.

> **Release gate:** publishing a build that carries the shared identity is blocked until Discord confirms this distribution model in writing (GATE-01). The release workflow refuses to run until the repository variable `OPENCORD_RELEASE_CLEARED=true` is set after that confirmation is recorded. Until then, use the source-build path below for local use.

> **For maintainers:** end users never create an application, but the project itself needs one. Create a single Discord application named **Opencord** once, store its Application ID as the `OPENCORD_APP_ID` repository secret, and every release gets it injected at build time. This is the same model VS Code, osu!, and PreMiD use.

### Host integrations and qualification

The installer can configure documented command-hook surfaces, but Opencord does not call a host supported until the named host version passes a visible Discord end-to-end test. Current status:

| Host | Integration | Qualification |
|---|---|---|
| OpenCode | Plugin API | Implemented; current v3.0.1 card visibility awaits confirmation |
| Claude Code | User hooks in `~/.claude/settings.json` | Configured when detected; host version and visible E2E pending; not advertised as supported yet |
| Codex CLI/desktop | User hooks in `$CODEX_HOME/hooks.json` | Configured when detected; version unverified and `/hooks` review/trust required; not advertised as supported yet |
| Gemini CLI | Hooks in `~/.gemini/settings.json` | Configured when detected; host version and visible E2E pending; not advertised as supported yet |
| Antigravity | App hooks in `~/.gemini/config/hooks.json` | **Blocked / not advertised as supported** until a version range and visible end-to-end test are established |
| ChatGPT chat/plugin directory | None | Unsupported: no local coding-session lifecycle API; MCP tools are not a presence transport |

Hook invocations forward only the host, opaque session ID (local IPC only), normalized lifecycle event, and a sanitized current tool label. Prompt text, transcript paths, working directories, tool arguments/results, and file contents are discarded at the hook boundary. Hook processes use the installed Node runtime and the single local Opencord core. Sessions end on the host's documented `SessionEnd` event; if a host exits without one, stale hook sessions expire after four hours without activity. A hook-only core shuts down two minutes after its last session clears.

Use `node opencord.js disable <host>` / `enable <host>` to disable or re-enable one hook adapter. Codex's hook trust review and administrator-managed policy remain in force; Opencord does not use trust bypass flags or modify managed configuration.

### Source / engineering build

The repository source intentionally contains no Application ID. If you run directly from source, use your own test app:

1. Go to https://discord.com/developers/applications → **New Application**
2. Give it a name (e.g. "Opencord")
3. **General Information** → copy the **Application ID** (not the Client Secret)
4. In OpenCode run `/opencord setup <YourApplicationID>`, or set `OPENCORD_CLIENT_ID` before starting OpenCode.

No logo, bot, or Rich Presence toggle is needed. `/opencord setup` is an engineering override, not the normal install path.

### Building a release

The build step injects the project identity and version into the artifact while keeping the ID out of the open-source source tree:

```bash
OPENCORD_APP_ID=<application-id> npm run build   # writes dist/opencord.js + dist/VERSION
```

```powershell
$env:OPENCORD_APP_ID="<application-id>"; npm run build
```

In CI, store the ID as the `OPENCORD_APP_ID` repository secret. Pushing a `v*` tag runs `.github/workflows/release.yml`, tests, builds, verifies the placeholder is gone, and attaches the artifacts. Never commit the ID or `dist/`.

### Host branding (maintainer, once)

The unified app can show a different logo per host while keeping one application ID. Upload each host image to the app:

1. Open the Opencord application → **Rich Presence** → **Art Assets**
2. Upload a 512×512 PNG named `host_opencode` (the asset name is what `large_image` references)
3. Add future hosts as `host_claude`, `host_gemini`, `host_codex`, `host_antigravity`

Asset names are case-sensitive and can take a few minutes to become available. The core handles the gap automatically: if Discord rejects the image, it retries without it and reports `host image: disabled` instead of breaking presence. No new Discord application is needed for a new host — one app, many host images.

## Commands

### In OpenCode

| Command | Description |
|---|---|
| `/opencord setup <ClientID>` | Engineering override for source builds; ignored when a build identity exists |
| `/opencord status` | Identity, core state, sessions, and each delivery stage |
| `/opencord enable` | Reconnect and resume presence |
| `/opencord disable` | Pause globally, clear presence, and disconnect this adapter |
| `/opencord test` | Send a test activity and report Discord's nonce-matched acknowledgement (visibility is separate) |

### Local CLI

Run these with the same JavaScript runtime that runs the plugin, or with Node 18+:

| Command | Description |
|---|---|
| `node opencord.js install` | Install the OpenCode plugin plus adapters for detected host configs |
| `node opencord.js repair` | Idempotently repair Opencord-owned plugin and hook entries |
| `node opencord.js uninstall` | Remove Opencord-owned host config entries and stop the local core |
| `node opencord.js disable <host>` / `enable <host>` | Independently disable or re-enable a hook adapter |
| `node opencord.js status` | Query the local core: adapters, sessions, endpoint, handshake, activity |
| `node opencord.js stop` | Stop the local core and clear presence |
| `node opencord.js doctor` | Install paths, core endpoint, log path, and next step |

## Status output

`/opencord status` reports each stage independently instead of collapsing everything into "connected":

```
Opencord: ✅ identity ready
identity: build-injected (ID: 123456789012345678)
host image: enabled (host_opencode)
local core: running (pid 4242, v3.0.0)
adapters: 1
sessions: 1 (selected: opencode/ses_abc)
host event observed: session.tool.called @ 12:05:04 PM
Discord endpoint: \\.\pipe\discord-ipc-0
handshake: ready
activity: acked @ 12:05:04 PM
visibility: unverified
```

- **identity** — `build-injected` (release), `environment override` (`OPENCORD_CLIENT_ID`), or `local override` (source build `/opencord setup`).
- **host image** — `enabled` when Discord accepts the host logo; `disabled` when the asset is missing or was rejected, with the text-only fallback active.
- **local core** — the single process that owns Discord IPC, with its PID and version.
- **adapters / sessions** — connected host runtimes and live sessions; the selected session is the one shown in Discord.
- **host event observed** — the last lifecycle event any adapter sent.
- **Discord endpoint** — the IPC pipe Discord is listening on.
- **handshake** — `pending` until Discord sends `READY`; never inferred from a socket write.
- **activity** — `pending`, `acked`, `rejected`, or `clearing`. `acked` means Discord echoed the nonce.
- **visibility** — always `unverified`: acknowledgement proves Discord accepted the payload, not that it rendered on your profile.

An acknowledgement is not proof of rendering. Only your own profile view is visibility evidence.

## Presence states

Discord shows the application name as the heading, the host logo as the large image, then these two lines:

| Session state | Discord shows |
|---|---|
| Host open, no session | Idle — <host label> |
| Session idle | Idle — <host label> · <session title> |
| Executing | Working — <host label> · <session title> |
| Tool running | Using <tool> — <host label> · <session title> |
| Waiting for input | Waiting for input — <host label> · <session title> |

The heading stays **Opencord** and the large image is the host logo (`host_opencode`, `host_claude`, and so on) for each configured host. Only qualified hosts should be considered supported.

## Troubleshooting

- **`identity: not configured` in a source build** — the source carries no identity. Run `/opencord setup <YourApplicationID>` or set `OPENCORD_CLIENT_ID`. Release builds should never show this.
- **`local core: unreachable`** — the plugin could not connect to or start the core. Run `node opencord.js doctor`, check `~/.opencord/core.log`, then restart OpenCode.
- **`handshake: pending`** — Discord accepted the local connection but has not sent `READY`. Make sure Discord desktop is running and signed in; the core retries with backoff. Multiple OpenCode windows no longer each open their own Discord connection, so the old handshake contention is gone.
- **`activity: rejected`** — Discord returned an error; the message appears under `last rejection`. `/opencord test` reproduces it with a known payload.
- **`host image: disabled` / no logo on your profile** — the `host_opencode` asset is missing or still propagating. Upload it under **Rich Presence → Art Assets** in the Discord app, wait a few minutes, then `/opencord enable`. Presence keeps working without the logo in the meantime.
- **Discord stays closed / restarts** — the core reconnects automatically with exponential backoff.
- **Activity not visible on your profile** — make sure Discord's **Activity Status** setting is enabled (User Settings → Activity Privacy).
- **After uninstall, presence returns until restart** — a running host process still holds the adapter. Close or restart OpenCode after `node opencord.js uninstall`.

## Development

```bash
npm test
```

The suite uses a fake Discord pipe and never touches the real Discord client or user host configs. It covers handshake → `READY`, split/partial frames, nonce-correlated `SET_ACTIVITY` acks, rejected activities, clearing presence, the privacy allowlist, identity precedence, release-build injection, deterministic arbitration, stale/reordered events, single-owner takeover, pause/resume, asset fallback, hook payload normalization/privacy, short-lived hook sessions, installer merge/repair/uninstall, and host policy/trust reporting. `OPENCORD_IPC_PATH` points the client at a specific Discord pipe; `OPENCORD_CORE_ENDPOINT` points adapters at a specific core endpoint.

## Uninstall

```bash
node opencord.js uninstall
```

This removes only Opencord-owned plugin and hook entries, stops the local core, and clears presence. Restart or reload each affected host. Codex may retain its own trust records; Opencord never edits those records.

## License

MIT
