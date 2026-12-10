import { Plugin } from "@opencode/plugin";
import { DiscordRPC } from "./discord-rpc.js";

/**
 * opencode-discord-rpc
 *
 * OpenCode V2 plugin that publishes your current session state to Discord
 * Rich Presence, so your friends can see what you're working on.
 *
 * Setup:
 *   1. Create a Discord application at https://discord.com/developers/applications
 *   2. Copy its Client ID
 *   3. Add the plugin to your opencode.json(c):
 *
 *      {
 *        "plugins": [
 *          { "package": "opencode-discord-rpc", "options": { "clientId": "YOUR_CLIENT_ID" } }
 *        ]
 *      }
 *
 *   Or set the DISCORD_CLIENT_ID environment variable instead of options.
 *
 *   4. Reload OpenCode (`/reload`).
 *
 * Presence states:
 *   • Idle           — "Idling in OpenCode"
 *   • Working        — "Working in OpenCode" (details: session title)
 *   • Tool running   — "Using <tool>" (details: session title)
 *   • Waiting input  — "Waiting for input" (details: session title)
 *   • No session     — "OpenCode"
 */

const DEFAULT_CLIENT_ID_PLACEHOLDER = "YOUR_DISCORD_CLIENT_ID";

function isPlaceholder(value) {
  if (!value || typeof value !== "string") return true;
  const v = value.trim();
  if (!v) return true;
  const lower = v.toLowerCase();
  return (
    lower === DEFAULT_CLIENT_ID_PLACEHOLDER.toLowerCase() ||
    lower === "your_discord_client_id" ||
    lower === "client_id" ||
    lower === "paste_your_client_id_here" ||
    /^\$\{[^}]+\}$/.test(v) // unreplaced env var reference like ${DISCORD_CLIENT_ID}
  );
}

function resolveClientId(ctx) {
  const option = ctx.options?.clientId;
  if (!isPlaceholder(option)) return option;
  return process.env.DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID_PLACEHOLDER;
}

// Friendly label for common tool names.
function toolLabel(toolName) {
  if (!toolName) return "";
  const map = {
    read: "Reading files",
    write: "Writing files",
    edit: "Editing code",
    grep: "Searching code",
    glob: "Finding files",
    task: "Running a task",
    bash: "Running commands",
    tedit: "Editing code",
    str_replace_editor: "Editing code",
    think: "Thinking",
    question: "Asking a question",
  };
  return map[toolName] || toolName;
}

export default Plugin.define({
  id: "opencode-discord-rpc",

  async setup(ctx) {
    const clientId = resolveClientId(ctx);
    const configured = clientId !== DEFAULT_CLIENT_ID_PLACEHOLDER;

    const rpc = new DiscordRPC(clientId, {
      onReady: () => {
        // Re-apply the current activity once Discord is ready.
        void refreshActivity();
      },
      onError: (err) => {
        if (!configured) {
          console.warn(
            "[opencode-discord-rpc] Discord Client ID not configured. " +
            "Create a free app at https://discord.com/developers/applications " +
            "and set clientId in your opencode.jsonc (or DISCORD_CLIENT_ID env var)."
          );
          return;
        }
        if (err.message.includes("not connected")) return;
        console.warn("[opencode-discord-rpc]", err.message);
      },
    });

    // Track the session we're reporting for.
    let activeSessionID = null;
    let activeSessionTitle = "OpenCode";
    let isWorking = false;
    let currentTool = null;
    let waitingForInput = false;

    function activityForState() {
      if (!activeSessionID) {
        return {
          name: "OpenCode",
          state: null,
          details: null,
          timestamps: null,
          assets: {
            large_image: "opencode",
            large_text: "OpenCode",
          },
        };
      }

      const now = Date.now();

      if (waitingForInput) {
        return {
          name: "Waiting for input",
          state: activeSessionTitle,
          details: null,
          timestamps: { start: now },
          assets: {
            large_image: "opencode",
            large_text: "OpenCode — Waiting for input",
          },
        };
      }

      if (currentTool) {
        return {
          name: `Using ${toolLabel(currentTool)}`,
          state: activeSessionTitle,
          details: null,
          timestamps: { start: now },
          assets: {
            large_image: "opencode",
            large_text: `OpenCode — ${toolLabel(currentTool)}`,
          },
        };
      }

      if (isWorking) {
        return {
          name: "Working in OpenCode",
          state: activeSessionTitle,
          details: null,
          timestamps: { start: now },
          assets: {
            large_image: "opencode",
            large_text: `OpenCode — Working on ${activeSessionTitle}`,
          },
        };
      }

      return {
        name: "Idling in OpenCode",
        state: activeSessionTitle,
        details: null,
        timestamps: null,
        assets: {
          large_image: "opencode",
          large_text: `OpenCode — ${activeSessionTitle}`,
        },
      };
    }

    let lastActivityKey = null;

    async function refreshActivity() {
      const activity = activityForState();
      const key = JSON.stringify(activity);
      if (key === lastActivityKey) return;
      lastActivityKey = key;
      rpc.setActivity(activity);
    }

    function clearActivity() {
      activeSessionID = null;
      activeSessionTitle = "OpenCode";
      isWorking = false;
      currentTool = null;
      waitingForInput = false;
      lastActivityKey = null;
      rpc.clearActivity();
    }

    // Register the /discord-rpc setup command for guided setup (like VS Code Discord RPC).
    await ctx.command.transform((editor) => {
      editor.add({
        name: "discord-rpc",
        description: "Set up Discord Rich Presence for OpenCode",
        execute: async () => {
          void ctx.session.prompt({
            text: "Discord Rich Presence setup:\n" +
              "1. Go to https://discord.com/developers/applications → New Application\n" +
              "2. Copy the Client ID from General Information\n" +
              "3. Add it to your opencode.jsonc under plugins[].options.clientId, or set DISCORD_CLIENT_ID env var\n" +
              "4. Run /reload",
            delivery: "queue",
          });
        },
      });
    });

    // Connect to Discord (best-effort; retries automatically if Discord isn't running yet).
    rpc.connect();

    // Subscribe to the OpenCode event stream.
    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        if (!event || !event.type) continue;
        try {
          await handleEvent(event);
        } catch {
          // Event handling must never throw into OpenCode.
        }
      }
    })();

    async function handleEvent(event) {
      const { type, data } = event;
      const sessionID = data?.sessionID;

      switch (type) {
        case "session.created": {
          // Only track root sessions (no parent).
          if (data?.parentID) return;
          activeSessionID = data.sessionID;
          activeSessionTitle = data.title || "OpenCode";
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          await refreshActivity();
          break;
        }

        case "session.deleted": {
          if (sessionID && sessionID !== activeSessionID) return;
          clearActivity();
          break;
        }

        case "session.renamed": {
          if (sessionID && sessionID !== activeSessionID) return;
          if (data?.title) activeSessionTitle = data.title;
          await refreshActivity();
          break;
        }

        case "session.execution.started": {
          if (sessionID && sessionID !== activeSessionID) return;
          activeSessionID = sessionID || activeSessionID;
          isWorking = true;
          currentTool = null;
          waitingForInput = false;
          if (data?.title) activeSessionTitle = data.title;
          await refreshActivity();
          break;
        }

        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted": {
          if (sessionID && sessionID !== activeSessionID) return;
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          await refreshActivity();
          break;
        }

        case "session.idle": {
          if (sessionID && sessionID !== activeSessionID) return;
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          await refreshActivity();
          break;
        }

        case "session.tool.called": {
          if (sessionID && sessionID !== activeSessionID) return;
          activeSessionID = sessionID || activeSessionID;
          isWorking = true;
          currentTool = data?.id || data?.tool || null;
          waitingForInput = false;
          await refreshActivity();
          break;
        }

        case "session.tool.success":
        case "session.tool.failed": {
          if (sessionID && sessionID !== activeSessionID) return;
          // Keep "working" but clear the specific tool.
          currentTool = null;
          await refreshActivity();
          break;
        }

        case "permission.asked": {
          if (sessionID && sessionID !== activeSessionID) return;
          activeSessionID = sessionID || activeSessionID;
          waitingForInput = true;
          currentTool = null;
          await refreshActivity();
          break;
        }

        case "permission.replied": {
          waitingForInput = false;
          await refreshActivity();
          break;
        }

        default:
          break;
      }
    }

    // Return cleanup function: unsubscribe and disconnect.
    return () => {
      controller.abort();
      rpc.disconnect();
    };
  },
});
