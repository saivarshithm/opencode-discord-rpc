// opencord — Discord Rich Presence for OpenCode
// Single-file CommonJS plugin. Drop into ~/.config/opencode/plugins/opencord.js and it just works.
//
// Setup flow:
//   1. Install: copy opencord.js to ~/.config/opencode/plugins/
//   2. Run /reload in OpenCode
//   3. Run /opencord setup <YourClientID>
//   4. Client ID is stored in OpenCode's durable storage — set once, works forever
//
// Get a free Client ID at https://discord.com/developers/applications → New Application

(function () {
  "use strict";

  const fs = require("fs");
  const path = require("path");
  const net = require("net");

  var PLUGIN_VERSION = "1.1.0";
  try {
    PLUGIN_VERSION = fs.readFileSync(path.join(__dirname, "VERSION"), "utf8").trim();
  } catch {}

  var PLUGIN_ID = "opencord";
  var DISCORD_PORTAL_URL = "https://discord.com/developers/applications";
  var STORAGE_KEY = "opencordClientId";

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Discord IPC client                                                  │
  // └─────────────────────────────────────────────────────────────────────┘

  const OP_HANDSHAKE = 0;
  const OP_ACTIVITY = 2;
  const WRITE_TIMEOUT_MS = 5000;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;

  let nonceCounter = 0;
  function nextNonce() {
    nonceCounter += 1;
    return String(nonceCounter);
  }

  function candidatePipes() {
    const platform = process.platform;
    const pipes = [];

    if (platform === "win32") {
      for (let i = 0; i < 10; i++) pipes.push("\\\\.\\pipe\\discord-ipc-" + i);
      return pipes;
    }

    const home = process.env.HOME || process.env.USERPROFILE || "";
    const xdg = process.env.XDG_RUNTIME_DIR;

    if (xdg) {
      for (let i = 0; i < 10; i++) pipes.push(xdg + "/discord-ipc-" + i);
    }
    if (home) {
      for (let i = 0; i < 10; i++) pipes.push(home + "/.config/discord/discord-ipc-" + i);
    }
    if (home) {
      for (let i = 0; i < 10; i++) pipes.push(home + "/Library/Application Support/discord/discord-ipc-" + i);
    }

    return pipes;
  }

  function OpencordRPC(clientId) {
    this.clientId = clientId;
    this.socket = null;
    this.connected = false;
    this.handshaked = false;
    this.connecting = false;
    this.destroyed = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pendingActivity = null;
    this.onReady = null;
    this.onError = null;
    this.onConnect = null;
  }

  OpencordRPC.prototype.connect = function () {
    var self = this;
    if (this.destroyed || this.connecting || this.connected) return;
    this.connecting = true;
    console.log("[opencord v" + PLUGIN_VERSION + "] Connecting to Discord IPC...");
    this.attemptNextPipe(0);
  };

  OpencordRPC.prototype.attemptNextPipe = function (index) {
    var self = this;
    if (this.destroyed || this.connected) {
      this.connecting = false;
      return;
    }
    var pipes = candidatePipes();
    if (index >= pipes.length) {
      this.connecting = false;
      console.warn("[opencord v" + PLUGIN_VERSION + "] No Discord IPC pipes found. Is Discord running?");
      this.scheduleReconnect();
      return;
    }

    var socket = net.createConnection(pipes[index]);
    var resolved = false;

    function onConnect() {
      if (resolved) return;
      resolved = true;
      console.log("[opencord v" + PLUGIN_VERSION + "] Connected to Discord IPC pipe: " + pipes[index]);
      self.attachSocket(socket);
    }
    function onError() {
      if (resolved) return;
      resolved = true;
      try { socket.destroy(); } catch {}
      self.attemptNextPipe(index + 1);
    }
    function onTimeout() {
      if (resolved) return;
      resolved = true;
      try { socket.destroy(); } catch {}
      self.attemptNextPipe(index + 1);
    }

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.setTimeout(WRITE_TIMEOUT_MS);
    socket.once("timeout", onTimeout);
  };

  OpencordRPC.prototype.attachSocket = function (socket) {
    var self = this;
    this.socket = socket;
    this.connected = true;
    this.connecting = false;
    this.reconnectAttempt = 0;

    socket.setNoDelay(true);

    socket.on("data", function (chunk) { self.handleData(chunk); });
    socket.on("error", function (err) {
      console.warn("[opencord v" + PLUGIN_VERSION + "] Socket error: " + err.message);
      self.teardown();
      self.scheduleReconnect();
    });
    socket.on("close", function () {
      if (self.destroyed) return;
      self.teardown();
      self.scheduleReconnect();
    });
    socket.on("timeout", function () { socket.destroy(); });

    this.sendFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId })
      .then(function () {
        self.handshaked = true;
        console.log("[opencord v" + PLUGIN_VERSION + "] Discord handshake complete.");
        if (self.onConnect) self.onConnect();
        if (self.onReady) self.onReady();
        if (self.pendingActivity) {
          var activity = self.pendingActivity;
          self.pendingActivity = null;
          self.setActivity(activity);
        }
      })
      .catch(function (err) {
        console.warn("[opencord v" + PLUGIN_VERSION + "] Handshake failed: " + err.message);
        self.teardown();
        self.scheduleReconnect();
      });
  };

  OpencordRPC.prototype.handleData = function (chunk) {
    var offset = 0;
    while (offset + 8 <= chunk.length) {
      var opcode = chunk.readInt32LE(offset);
      var length = chunk.readInt32LE(offset + 4);
      var end = offset + 8 + length;
      if (end > chunk.length) break;
      var payload = null;
      try { payload = JSON.parse(chunk.slice(offset + 8, end).toString("utf8")); } catch {}
      this.handleFrame(opcode, payload);
      offset = end;
    }
  };

  OpencordRPC.prototype.handleFrame = function (opcode, payload) {
    if (opcode !== 1) return; // DISPATCH only
    var evt = payload && payload.evt;
    if (evt === "ERROR") {
      var msg = payload && payload.data && payload.data.message
        ? payload.data.message
        : "Discord IPC error";
      console.warn("[opencord v" + PLUGIN_VERSION + "] Discord error: " + msg);
      if (this.onError) this.onError(new Error(msg));
    }
    if (evt === "READY") {
      console.log("[opencord v" + PLUGIN_VERSION + "] Discord READY received.");
      if (this.onReady) this.onReady();
    }
  };

  OpencordRPC.prototype.sendFrame = function (opcode, payload) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!self.socket || !self.connected) {
        reject(new Error("Discord RPC not connected"));
        return;
      }
      var body = Buffer.from(JSON.stringify(payload), "utf8");
      var frame = Buffer.alloc(8 + body.length);
      frame.writeInt32LE(opcode, 0);
      frame.writeInt32LE(body.length, 4);
      body.copy(frame, 8);

      var timer = setTimeout(function () {
        reject(new Error("Discord RPC write timed out"));
      }, WRITE_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      self.socket.write(frame, function (err) {
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      });
    });
  };

  OpencordRPC.prototype.setActivity = function (activity) {
    var self = this;
    if (!this.handshaked) {
      this.pendingActivity = activity;
      this.connect();
      return;
    }
    var cmd = activity ? "SET_ACTIVITY" : "CLEAR_ACTIVITY";
    var payload = {
      cmd: cmd,
      args: activity ? { activity: activity, pid: process.pid } : { pid: process.pid },
      nonce: nextNonce(),
    };
    console.log("[opencord v" + PLUGIN_VERSION + "] Setting Discord activity: " + (activity ? activity.name : "cleared"));
    this.sendFrame(OP_ACTIVITY, payload).catch(function (err) {
      console.warn("[opencord v" + PLUGIN_VERSION + "] Failed to set activity: " + err.message);
    });
  };

  OpencordRPC.prototype.clearActivity = function () {
    this.setActivity(null);
  };

  OpencordRPC.prototype.scheduleReconnect = function () {
    if (this.destroyed || this.reconnectTimer) return;
    this.connected = false;
    this.handshaked = false;
    this.socket = null;
    this.connecting = false;

    var delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, Math.min(this.reconnectAttempt, 6)),
      RECONNECT_MAX_MS
    );
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 7);

    var self = this;
    console.log("[opencord v" + PLUGIN_VERSION + "] Reconnecting in " + delay + "ms...");
    this.reconnectTimer = setTimeout(function () {
      self.reconnectTimer = null;
      if (!self.destroyed) self.connect();
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  };

  OpencordRPC.prototype.teardown = function () {
    this.connected = false;
    this.handshaked = false;
    if (this.socket) { try { this.socket.destroy(); } catch {}; this.socket = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  };

  OpencordRPC.prototype.disconnect = function () {
    this.destroyed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.clearActivity();
    this.teardown();
  };

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Plugin                                                              │
  // └─────────────────────────────────────────────────────────────────────┘

  function isConfigured(clientId) {
    return !!clientId && clientId.trim().length > 0;
  }

  function setup(ctx) {
    var storedClientId = null;
    var configured = false;
    var rpc = null;
    var setupShown = false;

    // Persistent elapsed time (like antigravity-rpc)
    var activityStartTime = Date.now();

    // Load stored Client ID from OpenCode's durable storage.
    (async function () {
      try {
        storedClientId = await ctx.storage.get(STORAGE_KEY);
      } catch {}
      if (!isConfigured(storedClientId)) {
        storedClientId = process.env.OPENCORD_CLIENT_ID || null;
      }
      configured = isConfigured(storedClientId);

      if (configured) {
        console.log("[opencord v" + PLUGIN_VERSION + "] Client ID loaded from storage. Connecting...");
        startRPC(storedClientId);
      } else if (!setupShown) {
        setupShown = true;
        showSetupNotice();
      }
    })();

    function startRPC(clientId) {
      if (rpc) {
        rpc.disconnect();
        rpc = null;
      }
      rpc = new OpencordRPC(clientId);
      rpc.onReady = function () {
        refreshActivity();
        console.log("[opencord v" + PLUGIN_VERSION + "] Discord Rich Presence connected and active.");
      };
      rpc.onConnect = function () {
        refreshActivity();
      };
      rpc.onError = function (err) {
        console.warn("[opencord v" + PLUGIN_VERSION + "] " + err.message);
      };
      rpc.connect();
    }

    function stopRPC() {
      if (rpc) {
        rpc.disconnect();
        rpc = null;
      }
      configured = false;
      clearActivityState();
    }

    function showSetupNotice() {
      console.warn(
        "\n[opencord v" + PLUGIN_VERSION + "] Discord Rich Presence — not configured yet.\n" +
        "  1. Create a free app at " + DISCORD_PORTAL_URL + " → New Application\n" +
        "  2. Copy the Client ID from General Information\n" +
        "  3. Run in OpenCode: /opencord setup <YourClientID>\n" +
        "  4. Stored automatically — no env vars needed.\n"
      );
    }

    // State tracking.
    var activeSessionID = null;
    var activeSessionTitle = "OpenCode";
    var activeFile = null;
    var isWorking = false;
    var currentTool = null;
    var waitingForInput = false;
    var lastActivityKey = null;

    function clearActivityState() {
      activeSessionID = null;
      activeSessionTitle = "OpenCode";
      activeFile = null;
      isWorking = false;
      currentTool = null;
      waitingForInput = false;
      lastActivityKey = null;
      activityStartTime = Date.now();
      if (rpc) rpc.clearActivity();
    }

    function toolLabel(name) {
      if (!name) return "";
      var map = {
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
      return map[name] || name;
    }

    function activityForState() {
      if (!activeSessionID) {
        return {
          name: "OpenCode",
          state: null,
          details: null,
          timestamps: { start: activityStartTime },
          assets: { large_image: "opencode", large_text: "OpenCode" },
        };
      }
      var now = Date.now();

      if (waitingForInput) {
        return {
          name: "Waiting for input",
          state: activeSessionTitle,
          details: null,
          timestamps: { start: activityStartTime },
          assets: { large_image: "opencode", large_text: "OpenCode — Waiting for input" },
        };
      }
      if (currentTool) {
        return {
          name: "Using " + toolLabel(currentTool),
          state: activeSessionTitle,
          details: activeFile || null,
          timestamps: { start: activityStartTime },
          assets: { large_image: "opencode", large_text: "OpenCode — " + toolLabel(currentTool) },
        };
      }
      if (isWorking) {
        return {
          name: "Working in OpenCode",
          state: activeSessionTitle,
          details: activeFile || null,
          timestamps: { start: activityStartTime },
          assets: { large_image: "opencode", large_text: "OpenCode — Working on " + activeSessionTitle },
        };
      }
      return {
        name: "Idling in OpenCode",
        state: activeSessionTitle,
        details: activeFile || null,
        timestamps: { start: activityStartTime },
        assets: { large_image: "opencode", large_text: "OpenCode — " + activeSessionTitle },
      };
    }

    function refreshActivity() {
      if (!rpc || !configured) return;
      var activity = activityForState();
      var key = JSON.stringify(activity);
      if (key === lastActivityKey) return;
      lastActivityKey = key;
      rpc.setActivity(activity);
    }

    // Subscribe to OpenCode events.
    var controller = new AbortController();
    (async function () {
      try {
        for await (var event of ctx.event.subscribe({ signal: controller.signal })) {
          if (!event || !event.type) continue;
          try { handleEvent(event); } catch {} // never throw into OpenCode
        }
      } catch {}
    })();

    function handleEvent(event) {
      var type = event.type;
      var data = event.data || {};
      var sessionID = data.sessionID;

      switch (type) {
        case "session.created":
          if (data.parentID) return;
          activeSessionID = data.sessionID;
          activeSessionTitle = data.title || "OpenCode";
          activeFile = null;
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          activityStartTime = Date.now();
          refreshActivity();
          break;

        case "session.deleted":
          if (sessionID && sessionID !== activeSessionID) return;
          clearActivityState();
          break;

        case "session.renamed":
          if (sessionID && sessionID !== activeSessionID) return;
          if (data.title) activeSessionTitle = data.title;
          refreshActivity();
          break;

        case "session.execution.started":
          activeSessionID = sessionID || activeSessionID;
          isWorking = true;
          currentTool = null;
          waitingForInput = false;
          activityStartTime = Date.now();
          if (data.title) activeSessionTitle = data.title;
          refreshActivity();
          break;

        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
          if (sessionID && sessionID !== activeSessionID) return;
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          refreshActivity();
          break;

        case "session.idle":
          if (sessionID && sessionID !== activeSessionID) return;
          isWorking = false;
          currentTool = null;
          waitingForInput = false;
          refreshActivity();
          break;

        case "session.tool.called":
          activeSessionID = sessionID || activeSessionID;
          isWorking = true;
          currentTool = data.id || data.tool || null;
          waitingForInput = false;
          activityStartTime = Date.now();
          refreshActivity();
          break;

        case "session.tool.success":
        case "session.tool.failed":
          if (sessionID && sessionID !== activeSessionID) return;
          currentTool = null;
          refreshActivity();
          break;

        case "session.text.delta":
          // Track current file being edited from text deltas
          if (data && data.filePath) {
            activeFile = data.filePath.split(/[\\\/]/).pop();
          }
          refreshActivity();
          break;

        case "permission.asked":
          if (sessionID && sessionID !== activeSessionID) return;
          activeSessionID = sessionID || activeSessionID;
          waitingForInput = true;
          currentTool = null;
          activityStartTime = Date.now();
          refreshActivity();
          break;

        case "permission.replied":
          waitingForInput = false;
          refreshActivity();
          break;
      }
    }

    // Commands: /opencord setup | status | enable | disable | test
    try {
      ctx.command.transform(function (editor) {
        editor.add({
          name: "opencord",
          description: "Configure Discord Rich Presence (setup, status, enable, disable, test)",
          execute: async function (input) {
            var sessionID = input.sessionID;
            var text = (input && input.prompt && input.prompt.text) || "";
            var parts = text.trim().split(/\s+/);
            var action = parts[0];

            function reply(message) {
              return ctx.session.prompt({
                sessionID: sessionID,
                text: message,
                delivery: "steer",
              });
            }

            if (action === "setup") {
              var clientId = parts.slice(1).join(" ").trim();
              if (!clientId) {
                await reply(
                  "🔧 Opencord setup\n\n" +
                  "1. Create a free app at " + DISCORD_PORTAL_URL + " → New Application\n" +
                  "2. Copy the Client ID from General Information\n" +
                  "3. Run: /opencord setup <YourClientID>\n" +
                  "   Example: /opencord setup 123456789012345678\n" +
                  "4. Stored automatically — no env vars needed.\n\n" +
                  "Check status: /opencord status"
                );
                return;
              }
              try {
                await ctx.storage.set(STORAGE_KEY, clientId);
                storedClientId = clientId;
                configured = true;
                startRPC(clientId);
                await reply(
                  "✅ Discord Client ID stored!\n" +
                  "Rich Presence is now active — your Discord profile will show your OpenCode session status.\n" +
                  "Check status: /opencord status"
                );
              } catch (err) {
                await reply("❌ Failed to store Client ID: " + err.message);
              }
              return;
            }

            if (action === "status") {
              var configuredMsg = configured ? "✅ Configured" : "❌ Not configured";
              var connectedMsg = rpc && rpc.connected ? " — connected to Discord" : " — not connected";
              var clientMsg = storedClientId ? " (ID: " + storedClientId + ")" : "";
              await reply("Opencord: " + configuredMsg + connectedMsg + clientMsg + "\n" +
                "Run /opencord setup <ClientID> to configure.");
              return;
            }

            if (action === "enable") {
              if (!configured) {
                await reply("❌ Not configured. Run /opencord setup first.");
                return;
              }
              if (rpc && rpc.connected) {
                await reply("✅ Already connected to Discord.");
                return;
              }
              startRPC(storedClientId);
              await reply("✅ Opencord enabled.");
              return;
            }

            if (action === "disable") {
              stopRPC();
              await reply("✅ Opencord disabled.");
              return;
            }

            if (action === "test") {
              if (!configured) {
                await reply("❌ Not configured. Run /opencord setup first.");
                return;
              }
              if (!rpc || !rpc.connected) {
                await reply("⚠️ Not connected to Discord. Attempting to reconnect...");
                startRPC(storedClientId);
                setTimeout(function () {
                  reply(rpc && rpc.connected ? "✅ Connected to Discord!" : "❌ Still not connected. Is Discord running?");
                }, 2000);
                return;
              }
              rpc.setActivity({
                name: "Testing OpenCode Opencord",
                state: "Discord Rich Presence test",
                details: null,
                timestamps: { start: Date.now() },
                assets: {
                  large_image: "opencode",
                  large_text: "OpenCode — Test",
                },
              });
              await reply("✅ Test activity sent to Discord! Check your profile.");
              return;
            }

            await reply(
              "Opencord commands:\n" +
              "  /opencord setup <ClientID>   — Configure your Discord Client ID\n" +
              "  /opencord status             — Check configuration status\n" +
              "  /opencord enable             — Connect to Discord\n" +
              "  /opencord disable            — Disconnect from Discord\n" +
              "  /opencord test               — Send a test activity to Discord\n\n" +
              "Get a Client ID at " + DISCORD_PORTAL_URL
            );
          },
        });
      });
    } catch {}

    return function cleanup() {
      controller.abort();
      if (rpc) rpc.disconnect();
    };
  }

  var pluginExport = {
    id: PLUGIN_ID,
    setup: setup,
  };

  pluginExport.server = function () {
    return {};
  };

  module.exports = pluginExport;

})();
