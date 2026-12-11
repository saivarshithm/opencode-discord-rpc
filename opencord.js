// opencord — Discord Rich Presence for AI coding platforms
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

  var PLUGIN_VERSION = "2.0.0";
  try {
    PLUGIN_VERSION = fs.readFileSync(path.join(__dirname, "VERSION"), "utf8").trim();
  } catch {}

  var PLUGIN_ID = "opencord";
  var DISCORD_PORTAL_URL = "https://discord.com/developers/applications";
  var STORAGE_KEY = "opencordClientId";

  // Release identity. The open-source source tree intentionally contains only
  // this placeholder: `npm run build` injects the project-owned Application ID
  // at release time from CI (OPENCORD_APP_ID), so no credential is embedded in
  // the public source or documented per-user. Source/engineering builds can
  // still use OPENCORD_CLIENT_ID or /opencord setup.
  var BUILD_CLIENT_ID = "__OPENCORD_BUILD_APP_ID__";

  function isApplicationId(value) {
    return typeof value === "string" && /^\d{17,20}$/.test(value.trim());
  }

  // Precedence: explicit environment override (engineering) → build-injected
  // project identity (release) → stored local override (source builds/legacy).
  // A release build always wins over a stale stored Client ID so old per-user
  // setup values cannot break zero-setup installs.
  function resolveClientId(options) {
    options = options || {};
    if (isApplicationId(process.env.OPENCORD_CLIENT_ID)) {
      return { id: process.env.OPENCORD_CLIENT_ID.trim(), source: "environment override" };
    }
    if (isApplicationId(options.buildId)) {
      return { id: options.buildId.trim(), source: "build-injected" };
    }
    if (isApplicationId(options.storedId)) {
      return { id: options.storedId.trim(), source: "local override" };
    }
    return { id: null, source: "none" };
  }

  // Host branding for the unified Opencord app. The Discord application name
  // stays "Opencord"; each host supplies its own large image (uploaded to the
  // app as an asset) and a label shown in the state line. Adding a host later
  // means adding an entry here and uploading its asset — no new application.
  var HOST = { id: "opencode", label: "OpenCode", asset: "host_opencode" };

  function hostState(title) {
    if (!title || title === HOST.label) return HOST.label;
    return HOST.label + " · " + title;
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Discord IPC client                                                  │
  // └─────────────────────────────────────────────────────────────────────┘

  // Discord IPC opcodes. Note: 1 is FRAME (all commands), 2 is CLOSE —
  // sending a SET_ACTIVITY frame with opcode 2 makes Discord hang up.
  const OP_HANDSHAKE = 0;
  const OP_FRAME = 1;
  const OP_CLOSE = 2;
  const OP_PING = 3;
  const OP_PONG = 4;

  const CONNECT_TIMEOUT_MS = 5000;
  // Discord can delay READY when several OpenCode processes hold IPC sockets
  // at once (multiple windows/servers). Wait longer before declaring failure,
  // otherwise a slow-but-valid handshake gets killed and retried in a loop.
  const HANDSHAKE_TIMEOUT_MS = 20000;
  const ACK_TIMEOUT_MS = 10000;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;
  const MAX_TEXT_LEN = 128;

  let nonceCounter = 0;
  function nextNonce() {
    nonceCounter += 1;
    return String(nonceCounter) + "-" + Date.now();
  }

  function truncateText(value) {
    if (typeof value !== "string") return null;
    var s = value.replace(/\s+/g, " ").trim();
    if (!s) return null;
    if (s.length < 2) s = s + "\u00a0";
    if (s.length > MAX_TEXT_LEN) s = s.slice(0, MAX_TEXT_LEN - 3) + "...";
    return s;
  }

  function buildActivity(fields) {
    var activity = {};
    var details = truncateText(fields.details);
    var state = truncateText(fields.state);
    if (details) activity.details = details;
    if (state) activity.state = state;
    if (fields.start) activity.timestamps = { start: fields.start };
    if (fields.assets) activity.assets = fields.assets;
    return activity;
  }

  // Enforce the privacy boundary at the last possible point: only these
  // fields may ever reach Discord, regardless of what a caller passes in.
  function allowlistActivity(activity) {
    if (!activity) return null;
    var out = {};
    var details = truncateText(activity.details);
    var state = truncateText(activity.state);
    if (details) out.details = details;
    if (state) out.state = state;
    if (activity.timestamps && typeof activity.timestamps.start === "number") {
      out.timestamps = { start: activity.timestamps.start };
    }
    if (activity.assets) {
      var assets = {};
      ["large_image", "large_text", "small_image", "small_text"].forEach(function (key) {
        if (typeof activity.assets[key] === "string" && activity.assets[key]) {
          assets[key] = activity.assets[key];
        }
      });
      if (Object.keys(assets).length) out.assets = assets;
    }
    return Object.keys(out).length ? out : null;
  }

  function candidatePipes() {
    if (process.env.OPENCORD_IPC_PATH) return [process.env.OPENCORD_IPC_PATH];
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
    this.connectTimer = null;
    this.handshakeTimer = null;
    this.pendingActivity = null;
    this.pendingActivityWaiter = null;
    this.pending = new Map(); // nonce -> { resolve, reject, timer }
    this.rxBuffer = Buffer.alloc(0);
    this.stages = {
      hostEvent: null,
      endpoint: null,
      handshake: "idle",
      activity: "none",
      visibility: "unverified",
    };
    this.lastAckAt = 0;
    this.lastActivity = null;
    this.lastReject = null;
    this.lastError = null;
    this.onReady = null;
    this.onError = null;
    this.onConnect = null;
    this.onDisconnect = null;
  }

  OpencordRPC.prototype.connect = function () {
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
      this.lastError = "No Discord IPC pipe found. Is Discord running?";
      console.warn("[opencord v" + PLUGIN_VERSION + "] " + this.lastError);
      this.scheduleReconnect();
      return;
    }

    var socket = net.createConnection(pipes[index]);
    var resolved = false;

    function clearConnectTimer() {
      if (self.connectTimer) {
        clearTimeout(self.connectTimer);
        self.connectTimer = null;
      }
    }
    function onConnect() {
      if (resolved) return;
      resolved = true;
      clearConnectTimer();
      self.stages.endpoint = pipes[index];
      console.log("[opencord v" + PLUGIN_VERSION + "] Connected to Discord IPC pipe: " + pipes[index]);
      self.attachSocket(socket);
    }
    function onError() {
      if (resolved) return;
      resolved = true;
      clearConnectTimer();
      try { socket.destroy(); } catch {}
      self.attemptNextPipe(index + 1);
    }

    socket.once("connect", onConnect);
    socket.once("error", onError);
    this.connectTimer = setTimeout(function () {
      if (resolved) return;
      resolved = true;
      try { socket.destroy(); } catch {}
      self.attemptNextPipe(index + 1);
    }, CONNECT_TIMEOUT_MS);
    if (this.connectTimer.unref) this.connectTimer.unref();
  };

  OpencordRPC.prototype.attachSocket = function (socket) {
    var self = this;
    this.socket = socket;
    this.connected = true;
    this.handshaked = false;
    this.connecting = false;
    this.reconnectAttempt = 0;
    this.rxBuffer = Buffer.alloc(0);
    this.stages.handshake = "pending";

    socket.setNoDelay(true);

    socket.on("data", function (chunk) { self.handleData(chunk); });
    socket.on("error", function (err) {
      if (self.socket !== socket) return; // already torn down
      self.lastError = err.message;
      console.warn("[opencord v" + PLUGIN_VERSION + "] Socket error: " + err.message);
      self.teardown();
      self.scheduleReconnect();
    });
    socket.on("close", function () {
      if (self.destroyed || self.socket !== socket) return; // already torn down
      self.teardown();
      self.scheduleReconnect();
    });

    // Send the handshake, but do not treat the write as success.
    // handshaked only becomes true when Discord actually replies with READY.
    this.handshakeTimer = setTimeout(function () {
      if (self.destroyed || self.handshaked) return;
      self.stages.handshake = "failed";
      self.lastError = "Discord did not answer the handshake (no READY)";
      console.warn("[opencord v" + PLUGIN_VERSION + "] " + self.lastError);
      self.teardown();
      self.scheduleReconnect();
    }, HANDSHAKE_TIMEOUT_MS);
    if (this.handshakeTimer.unref) this.handshakeTimer.unref();

    this.sendFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId }).catch(function (err) {
      self.lastError = "Handshake write failed: " + err.message;
      console.warn("[opencord v" + PLUGIN_VERSION + "] " + self.lastError);
      self.teardown();
      self.scheduleReconnect();
    });
  };

  OpencordRPC.prototype.handleData = function (chunk) {
    this.rxBuffer = this.rxBuffer.length ? Buffer.concat([this.rxBuffer, chunk]) : chunk;
    var offset = 0;
    while (this.rxBuffer.length - offset >= 8) {
      var opcode = this.rxBuffer.readInt32LE(offset);
      var length = this.rxBuffer.readInt32LE(offset + 4);
      if (length < 0 || length > 8 * 1024 * 1024) {
        // Corrupt frame length; drop the buffer and reconnect.
        this.rxBuffer = Buffer.alloc(0);
        this.teardown();
        this.scheduleReconnect();
        return;
      }
      if (this.rxBuffer.length - offset - 8 < length) break; // wait for the rest
      var payload = null;
      try {
        payload = JSON.parse(this.rxBuffer.slice(offset + 8, offset + 8 + length).toString("utf8"));
      } catch {}
      this.handleFrame(opcode, payload);
      offset += 8 + length;
    }
    this.rxBuffer = offset ? this.rxBuffer.slice(offset) : this.rxBuffer;
  };

  OpencordRPC.prototype.handleFrame = function (opcode, payload) {
    if (opcode === OP_PING) {
      try { this.sendFrame(OP_PONG, payload || {}); } catch {}
      return;
    }
    if (opcode === OP_CLOSE) {
      var reason = payload && payload.message ? payload.message : "Discord closed the IPC socket";
      var code = payload && payload.code != null ? payload.code : "?";
      this.lastError = reason + " (code " + code + ")";
      this.stages.handshake = "closed";
      console.warn("[opencord v" + PLUGIN_VERSION + "] " + this.lastError);
      this.teardown();
      this.scheduleReconnect();
      return;
    }
    if (opcode !== OP_FRAME || !payload) return;

    var evt = payload.evt;
    if (evt === "READY") {
      this.handshaked = true;
      this.stages.handshake = "ready";
      this.lastError = null;
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      console.log("[opencord v" + PLUGIN_VERSION + "] Discord READY received — handshake verified.");
      this.flushPendingActivity();
      if (this.onReady) this.onReady();
      return;
    }

    if (evt === "ERROR") {
      var message = payload.data && payload.data.message ? payload.data.message : "Discord IPC error";
      var err = new Error(message);
      this.lastError = message;
      this.lastReject = { at: Date.now(), message: message, code: payload.data && payload.data.code };
      this.stages.activity = "rejected";
      console.warn("[opencord v" + PLUGIN_VERSION + "] Discord error: " + message);
      this.rejectPending(payload.nonce, err);
      if (this.onError) this.onError(err);
      return;
    }

    // Command responses (SET_ACTIVITY acks) have evt === null and echo the nonce.
    if (payload.nonce && this.pending.has(payload.nonce)) {
      var entry = this.pending.get(payload.nonce);
      this.pending.delete(payload.nonce);
      if (entry.timer) clearTimeout(entry.timer);
      this.lastAckAt = Date.now();
      this.lastActivity = entry.activity;
      this.stages.activity = "acked";
      this.lastReject = null;
      entry.resolve(payload);
    }
  };

  OpencordRPC.prototype.flushPendingActivity = function () {
    if (this.pendingActivityWaiter) {
      var waiter = this.pendingActivityWaiter;
      var activity = this.pendingActivity;
      this.pendingActivityWaiter = null;
      this.pendingActivity = null;
      this.setActivity(activity).then(waiter.resolve, waiter.reject);
      return;
    }
    if (this.pendingActivity) {
      var pending = this.pendingActivity;
      this.pendingActivity = null;
      this.setActivity(pending).catch(function () {});
    }
  };

  OpencordRPC.prototype.rejectPending = function (nonce, err) {
    if (nonce && this.pending.has(nonce)) {
      var entry = this.pending.get(nonce);
      this.pending.delete(nonce);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
      return;
    }
    // Without a nonce we can only fail everything in flight.
    var self = this;
    this.pending.forEach(function (entry, key) {
      self.pending.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    });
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
      }, CONNECT_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      self.socket.write(frame, function (err) {
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      });
    });
  };

  OpencordRPC.prototype.setActivity = function (activity) {
    var self = this;
    activity = allowlistActivity(activity);
    this.stages.activity = activity ? "pending" : "clearing";
    if (!this.handshaked) {
      this.pendingActivity = activity;
      this.connect();
      return new Promise(function (resolve, reject) {
        if (self.pendingActivityWaiter) {
          self.pendingActivityWaiter.reject(new Error("Superseded before handshake completed"));
        }
        self.pendingActivityWaiter = { resolve: resolve, reject: reject };
      });
    }

    var nonce = nextNonce();
    var args = activity ? { activity: activity, pid: process.pid } : { pid: process.pid };
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        self.pending.delete(nonce);
        self.stages.activity = "rejected";
        self.lastReject = { at: Date.now(), message: "no acknowledgement within " + ACK_TIMEOUT_MS + "ms" };
        reject(new Error("Discord did not acknowledge the activity"));
      }, ACK_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      self.pending.set(nonce, { resolve: resolve, reject: reject, timer: timer, activity: activity });
      self.sendFrame(OP_FRAME, { cmd: "SET_ACTIVITY", args: args, nonce: nonce }).catch(function (err) {
        var entry = self.pending.get(nonce);
        if (entry) {
          self.pending.delete(nonce);
          if (entry.timer) clearTimeout(entry.timer);
        }
        self.stages.activity = "rejected";
        self.lastReject = { at: Date.now(), message: err.message };
        reject(err);
      });
    });
  };

  OpencordRPC.prototype.clearActivity = function () {
    return this.setActivity(null);
  };

  OpencordRPC.prototype.scheduleReconnect = function () {
    if (this.destroyed || this.reconnectTimer) return;
    this.connected = false;
    this.handshaked = false;
    this.socket = null;
    this.connecting = false;
    if (this.stages.handshake !== "failed") this.stages.handshake = "disconnected";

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
    if (this.stages.handshake !== "failed") this.stages.handshake = "disconnected";
    if (this.handshakeTimer) { clearTimeout(this.handshakeTimer); this.handshakeTimer = null; }
    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.socket) { try { this.socket.destroy(); } catch {}; this.socket = null; }
    this.rxBuffer = Buffer.alloc(0);

    var err = new Error("Discord connection closed");
    if (this.pendingActivityWaiter) {
      var waiter = this.pendingActivityWaiter;
      this.pendingActivityWaiter = null;
      waiter.reject(err);
    }
    this.pending.forEach(function (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    });
    this.pending.clear();

    if (this.onDisconnect) {
      try { this.onDisconnect(); } catch {}
    }
  };

  OpencordRPC.prototype.disconnect = function () {
    var self = this;
    this.destroyed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.handshaked && this.socket) {
      // Clear presence, then close. Best-effort — never throw during cleanup.
      this.setActivity(null).catch(function () {}).then(function () {
        self.teardown();
      });
      var t = setTimeout(function () { self.teardown(); }, ACK_TIMEOUT_MS);
      if (t.unref) t.unref();
    } else {
      this.teardown();
    }
  };

  OpencordRPC.prototype.noteHostEvent = function (type) {
    this.stages.hostEvent = { type: type, at: Date.now() };
  };

  OpencordRPC.prototype.describe = function () {
    var host = this.stages.hostEvent
      ? this.stages.hostEvent.type + " @ " + new Date(this.stages.hostEvent.at).toLocaleTimeString()
      : "none observed yet";
    var handshake = this.destroyed ? "stopped" : this.stages.handshake;
    var activity = this.stages.activity;
    if (this.stages.activity === "acked" && this.lastAckAt) {
      activity += " @ " + new Date(this.lastAckAt).toLocaleTimeString();
    }
    var lines = [
      "host event observed: " + host,
      "local core: running",
      "Discord endpoint: " + (this.stages.endpoint || "not found"),
      "handshake: " + handshake,
      "activity: " + activity,
      "visibility: " + this.stages.visibility,
    ];
    if (this.lastReject) lines.push("last rejection: " + this.lastReject.message);
    if (this.lastError) lines.push("last error: " + this.lastError);
    return lines.join("\n");
  };

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Plugin                                                              │
  // └─────────────────────────────────────────────────────────────────────┘

  function setup(ctx) {
    var storedClientId = null;
    var identitySource = "none";
    var configured = false;
    var rpc = null;
    var setupShown = false;

    // Persistent elapsed time (like antigravity-rpc)
    var activityStartTime = Date.now();

    // Resolve the Discord identity: environment override → build-injected
    // project identity → stored local override (source/engineering builds).
    (async function () {
      var stored = null;
      try {
        stored = await ctx.storage.get(STORAGE_KEY);
      } catch {}
      var resolved = resolveClientId({ buildId: BUILD_CLIENT_ID, storedId: stored });
      storedClientId = resolved.id;
      identitySource = resolved.source;
      configured = !!resolved.id;

      if (configured) {
        console.log("[opencord v" + PLUGIN_VERSION + "] Identity (" + identitySource + ") loaded. Connecting...");
        startRPC(resolved.id);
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
        console.log("[opencord v" + PLUGIN_VERSION + "] Discord Rich Presence ready — sending activity.");
        refreshActivity(true);
      };
      rpc.onError = function (err) {
        console.warn("[opencord v" + PLUGIN_VERSION + "] " + err.message);
      };
      rpc.onDisconnect = function () {
        lastActivityKey = null;
      };
      rpc.connect();
    }

    function stopRPC() {
      if (rpc) {
        rpc.disconnect();
        rpc = null;
      }
      clearActivityState();
    }

    function showSetupNotice() {
      console.warn(
        "\n[opencord v" + PLUGIN_VERSION + "] Discord Rich Presence — no identity in this build.\n" +
        "  Release builds include the project identity; users need no setup.\n" +
        "  Engineering/source build: /opencord setup <YourClientID> or set OPENCORD_CLIENT_ID.\n" +
        "  (Get a test app at " + DISCORD_PORTAL_URL + " — not required for release builds.)\n"
      );
    }

    // State tracking. Privacy: only the session title and the current tool
    // name are ever sent to Discord — never prompts, filenames, or paths.
    var activeSessionID = null;
    var activeSessionTitle = HOST.label;
    var isWorking = false;
    var currentTool = null;
    var waitingForInput = false;
    var lastActivityKey = null;
    var lastHostEvent = null;
    // Turns off automatically if Discord rejects the host image, so presence
    // still works before the asset is uploaded to the application.
    var hostAssetsAvailable = true;

    function hostAssets() {
      if (!hostAssetsAvailable) return null;
      return { large_image: HOST.asset, large_text: HOST.label };
    }

    function withoutAssets(activity) {
      var copy = {};
      for (var key in activity) {
        if (key !== "assets") copy[key] = activity[key];
      }
      return copy;
    }

    // Send an activity; if Discord rejects it and the only extra is the host
    // image, retry without assets and remember that the asset is missing.
    function sendWithAssetFallback(activity) {
      return rpc.setActivity(activity).then(function () {
        return { fellBack: false };
      }).catch(function (err) {
        if (!activity.assets || !/invalid|asset|image/i.test(err.message)) throw err;
        hostAssetsAvailable = false;
        lastActivityKey = JSON.stringify(withoutAssets(activity));
        return rpc.setActivity(withoutAssets(activity)).then(function () {
          console.warn(
            "[opencord v" + PLUGIN_VERSION + "] Host image '" + HOST.asset +
            "' is not available; showing text-only presence. Upload it under " +
            "Rich Presence → Art Assets to enable the logo."
          );
          return { fellBack: true };
        });
      });
    }

    function clearActivityState() {
      activeSessionID = null;
      activeSessionTitle = HOST.label;
      isWorking = false;
      currentTool = null;
      waitingForInput = false;
      lastActivityKey = null;
      activityStartTime = Date.now();
      if (rpc && rpc.handshaked) rpc.clearActivity().catch(function () {});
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
        return buildActivity({ details: "Idle", state: HOST.label, start: activityStartTime, assets: hostAssets() });
      }
      if (waitingForInput) {
        return buildActivity({ details: "Waiting for input", state: hostState(activeSessionTitle), start: activityStartTime, assets: hostAssets() });
      }
      if (currentTool) {
        return buildActivity({ details: "Using " + toolLabel(currentTool), state: hostState(activeSessionTitle), start: activityStartTime, assets: hostAssets() });
      }
      if (isWorking) {
        return buildActivity({ details: "Working", state: hostState(activeSessionTitle), start: activityStartTime, assets: hostAssets() });
      }
      return buildActivity({ details: "Idle", state: hostState(activeSessionTitle), start: activityStartTime, assets: hostAssets() });
    }

    function refreshActivity(force) {
      if (!rpc || !configured) return;
      // Until Discord has actually sent READY, hold off. onReady() will send
      // the current state as soon as the handshake is verified.
      if (!rpc.handshaked) return;
      var activity = activityForState();
      var key = JSON.stringify(activity);
      if (!force && key === lastActivityKey) return;
      lastActivityKey = key;
      sendWithAssetFallback(activity).catch(function (err) {
        if (lastActivityKey === key) lastActivityKey = null;
        console.warn("[opencord v" + PLUGIN_VERSION + "] Activity not applied: " + err.message);
      });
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
      lastHostEvent = { type: type, at: Date.now() };
      if (rpc) rpc.noteHostEvent(type);

      switch (type) {
        case "session.created":
          if (data.parentID) return;
          activeSessionID = data.sessionID;
          activeSessionTitle = data.title || HOST.label;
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
              if (identitySource === "build-injected") {
                await reply(
                  "ℹ️ This release already includes the Opencord identity" +
                  (storedClientId ? " (ID: " + storedClientId + ")" : "") +
                  ".\nNo setup is needed.\n" +
                  "Engineering override: build from source and set OPENCORD_CLIENT_ID."
                );
                return;
              }
              if (identitySource === "environment override") {
                await reply("ℹ️ The identity is set by OPENCORD_CLIENT_ID. Unset it to use a stored Client ID.");
                return;
              }
              if (!clientId) {
                await reply(
                  "🔧 Opencord engineering setup (source builds only)\n\n" +
                  "Release builds already include the project identity — no setup is needed.\n\n" +
                  "For a source build:\n" +
                  "1. Create a test app at " + DISCORD_PORTAL_URL + " → New Application\n" +
                  "2. Copy the Client ID from General Information\n" +
                  "3. Run: /opencord setup <YourClientID>\n" +
                  "   Example: /opencord setup 123456789012345678\n" +
                  "4. Stored automatically — no env vars needed.\n\n" +
                  "Check status: /opencord status"
                );
                return;
              }
              if (!isApplicationId(clientId)) {
                await reply("❌ That does not look like a Discord Application ID (17–20 digits).");
                return;
              }
              try {
                await ctx.storage.set(STORAGE_KEY, clientId);
                storedClientId = clientId;
                identitySource = "local override";
                configured = true;
                startRPC(clientId);
                await reply(
                  "✅ Engineering Client ID stored!\n" +
                  "Opencord is connecting to Discord. Run /opencord status to confirm READY.\n" +
                  "Your profile will show the session title and current tool only — never prompts or file contents."
                );
              } catch (err) {
                await reply("❌ Failed to store Client ID: " + err.message);
              }
              return;
            }

            if (action === "status") {
              var configuredMsg = configured ? "✅ identity ready" : "❌ no identity";
              var identityMsg = configured
                ? identitySource + (storedClientId ? " (ID: " + storedClientId + ")" : "")
                : "not configured";
              var hostMsg = lastHostEvent
                ? lastHostEvent.type + " @ " + new Date(lastHostEvent.at).toLocaleTimeString()
                : "none observed yet";
              var report = rpc
                ? rpc.describe()
                : "host event observed: " + hostMsg + "\nlocal core: running\nDiscord endpoint: not searched\nhandshake: not started\nactivity: none\nvisibility: unverified";
              var hint = configured ? "" : "\nRelease builds include the identity; source builds: /opencord setup <ClientID>.";
              var imageMsg = hostAssetsAvailable
                ? "enabled (" + HOST.asset + ")"
                : "disabled — upload asset '" + HOST.asset + "' to the Discord app";
              await reply("Opencord: " + configuredMsg + "\nidentity: " + identityMsg + "\nhost image: " + imageMsg + "\n" + report + hint);
              return;
            }

            if (action === "enable") {
              if (!configured) {
                await reply("❌ No Discord identity in this build. Release builds include it; source builds: /opencord setup <ClientID>.");
                return;
              }
              if (rpc && rpc.handshaked) {
                await reply("✅ Already connected and READY.");
                return;
              }
              startRPC(storedClientId);
              await reply("✅ Opencord enabled. Run /opencord status to confirm READY.");
              return;
            }

            if (action === "disable") {
              stopRPC();
              await reply("✅ Opencord disabled and presence cleared.");
              return;
            }

            if (action === "test") {
              if (!configured) {
                await reply("❌ No Discord identity in this build. Release builds include it; source builds: /opencord setup <ClientID>.");
                return;
              }
              if (!rpc || !rpc.handshaked) {
                if (!rpc) startRPC(storedClientId);
                await reply("⚠️ Not READY yet. Opencord is connecting — run /opencord status in a few seconds.");
                return;
              }
              var testActivity = buildActivity({
                details: "Testing Opencord",
                state: hostState("Discord Rich Presence test"),
                start: Date.now(),
                assets: hostAssets(),
              });
              try {
                var result = await sendWithAssetFallback(testActivity);
                if (result.fellBack) {
                  await reply("✅ Discord acknowledged the test activity without the host image.\n" +
                    "Upload asset '" + HOST.asset + "' under Rich Presence → Art Assets to enable the logo.\n" +
                    "Visibility: unverified — check your profile.");
                } else {
                  await reply("✅ Discord acknowledged the test activity with the " + HOST.label + " image (nonce-matched).\n" +
                    "Visibility: unverified — check your profile. An acknowledgement is not proof of rendering.");
                }
              } catch (err) {
                await reply("❌ Discord did not acknowledge the test activity: " + err.message +
                  "\nTry restarting Discord, then /opencord enable.");
              }
              refreshActivity(true);
              return;
            }

            await reply(
              "Opencord commands:\n" +
              "  /opencord setup <ClientID>   — Engineering override (source builds only)\n" +
              "  /opencord status             — Show identity and delivery stages\n" +
              "  /opencord enable             — Connect to Discord\n" +
              "  /opencord disable            — Disconnect from Discord\n" +
              "  /opencord test               — Send a test activity to Discord\n\n" +
              "Release builds include the Opencord identity — no app or ID entry is needed.\n" +
              "Engineering builds can use a test app from " + DISCORD_PORTAL_URL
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

  // Exposed for engineering validation tests only. Not a public API.
  pluginExport.__test = {
    OpencordRPC: OpencordRPC,
    buildActivity: buildActivity,
    allowlistActivity: allowlistActivity,
    candidatePipes: candidatePipes,
    resolveClientId: resolveClientId,
    isApplicationId: isApplicationId,
    HOST: HOST,
    hostState: hostState,
    BUILD_CLIENT_ID: BUILD_CLIENT_ID,
    PLUGIN_VERSION: PLUGIN_VERSION,
  };

  module.exports = pluginExport;

})();
