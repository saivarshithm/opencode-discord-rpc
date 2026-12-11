# Opencord

## What This Is

Opencord is a Discord Rich Presence product that shows a person's AI coding activity across supported coding assistants. It provides one guided installation flow and host-specific adapters that report activity to a shared local presence service, so users do not have to create a Discord developer application or manually configure a Client ID.

The first supported hosts are OpenCode, Claude Code, Gemini CLI, Codex CLI, and Antigravity. The architecture should make later adapters for Cursor, Windsurf, Cline, Roo Code, Continue, and other compatible tools practical without claiming support before each integration is verified.

## Core Value

A user installs Opencord once, opens a supported AI coding tool, and sees accurate, useful Opencord activity in Discord without creating a Discord application or entering an ID.

## Requirements

### Validated

(None yet — the current repository contains a prototype, but users have reported that presence does not reliably appear in Discord. Existing behavior is not considered validated until end-to-end checks pass.)

### Active

- [ ] Opencord uses a project-managed shared Discord application identity by default, with no per-user Developer Portal setup or Client ID entry.
- [ ] Research confirms the shared-application approach is compatible with current Discord policies and Rich Presence behavior before it is adopted for release.
- [ ] A single guided installer detects supported AI coding tools, installs their adapters, and reports setup/permission requirements clearly.
- [ ] The initial release supports OpenCode, Claude Code, Gemini CLI, Codex CLI, and Antigravity through independently testable adapters.
- [ ] A shared local presence core normalizes adapter events and sends one coherent activity to Discord, handling concurrent clients deterministically.
- [ ] Discord IPC framing, handshake, acknowledgements/errors, reconnect, and cleanup are robust and covered by tests.
- [ ] Connection status reflects a completed Discord handshake and successful activity acknowledgement, not merely a local socket write.
- [ ] Presence includes task/session title and current tool when available, while excluding prompt text, filenames, and filesystem paths by default.
- [ ] Each supported host has a reproducible end-to-end verification path that confirms the activity is actually visible in Discord.
- [ ] Repository name, package/plugin identity, install instructions, documentation site, and release versioning consistently use Opencord.

### Out of Scope

- Per-user Discord application creation as the normal install path — it contradicts the zero-setup core value. If a shared app identity is not viable, stop release planning and explain the external constraint instead of silently requiring users to register.
- Sending prompts, source contents, or filesystem paths to Discord.
- Claiming support for AI tools without a maintained adapter and a passing integration check.
- Replacing the AI coding assistants themselves or synchronizing their conversation contents.

## Context

- The current repository is a small JavaScript/CommonJS Discord IPC prototype with an OpenCode plugin. It has repeatedly reported that activity was sent or connected even when the user could not see it; those messages are not proof of successful Rich Presence delivery.
- Current user priority is reliable presence across multiple AI coding tools, automatic installation, and no user-created Discord application.
- Existing activity details should be treated as potentially private. The chosen default allows task/session titles and tool names, but not prompt text, filenames, or paths.
- A prior review of other Rich Presence integrations found examples that use a fixed application ID. This is a research lead only, not proof that sharing the project's Discord application ID is allowed or that all assets/activities will work; verify against current official Discord documentation and observed IPC responses.
- The user has observed the Discord Activity Privacy setting is enabled. Troubleshooting must therefore investigate the implementation and Discord response path rather than repeatedly assuming that setting is disabled.

## Constraints

- **Platform policy:** Shared application identity and asset use must be validated against current Discord Developer Terms, Rich Presence documentation, and actual client behavior before release.
- **Host compatibility:** Each coding assistant has distinct plugin, hook, or lifecycle APIs; adapter support must be explicit, version-aware where needed, and tested independently.
- **Runtime:** The presence service must support Windows, macOS, and Linux Discord IPC endpoints, with graceful degradation when Discord is unavailable.
- **Privacy:** Do not publish prompts, file contents, filenames, or absolute paths. Task/session title and tool reporting must be clearly documented and controllable.
- **Distribution:** Installation should not depend on users manually copying files or editing configuration. Keep a documented manual recovery path for debugging.
- **Identity:** Use the public-facing project name Opencord consistently in repo, package, plugin identifiers, website, and command names.

## Key Decisions

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Zero user-created Discord application setup is a release requirement | The user wants Opencord to work by default for everyone | — Pending platform research |
| Prefer a shared project-managed application ID; do not silently fall back to per-user registration | Other integrations suggest a shared ID may be feasible, but policy and runtime behavior need verification | — Pending research |
| Initial host set is OpenCode, Claude Code, Gemini CLI, Codex CLI, and Antigravity | These are the user's named tools plus widely relevant coding-agent clients | — Pending roadmap |
| Next adapters are Cursor, Windsurf, Cline, Roo Code, and Continue | Keep the architecture extensible without claiming unverified support in v1 | — Pending roadmap |
| Default activity may show task/session title and tool name; never prompt/file/path data | Useful activity with a privacy-preserving boundary | — Pending |
| Use a shared local presence core with per-host adapters | Host event APIs differ, while Discord RPC should have one implementation and owner | — Pending architecture research |

## Evolution

This document evolves at phase transitions and milestone boundaries.

**After each phase transition** (via `/gsd-transition`):
1. Requirements invalidated? → Move to Out of Scope with reason
2. Requirements validated? → Move to Validated with phase reference
3. New requirements emerged? → Add to Active
4. Decisions to log? → Add to Key Decisions
5. "What This Is" still accurate? → Update if drifted

**After each milestone** (via `/gsd-complete-milestone`):
1. Full review of all sections
2. Core Value check — still the right priority?
3. Audit Out of Scope — reasons still valid?

---
*Last updated: 2026-12-11 after initial project definition*
