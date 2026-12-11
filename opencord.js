// opencord — Discord Rich Presence for AI coding platforms
//
// Architecture (v3):
//   host adapter (OpenCode plugin, future hook clients)
//        │  newline-delimited JSON over a per-user local endpoint
//        ▼
//   one Opencord core process  ── owns the only Discord IPC connection
//        │
//        ▼
//   Discord desktop (Rich Presence)
//
// The OpenCode plugin auto-loads from ~/.config/opencode/plugins/. It starts the
// core on first use and sends only allowlisted lifecycle fields. The core
// arbitrates concurrent sessions deterministically and is the only process that
// opens a Discord IPC socket.
//
// CLI:
//   node opencord.js install      copy this plugin into detected hosts
//   node opencord.js uninstall    remove Opencord-owned plugin files
//   node opencord.js status       query the local core
//   node opencord.js stop         stop the local core and clear presence
//   node opencord.js doctor       install + core diagnostics
//   node opencord.js --core       run the core daemon (internal)

(function () {
  "use strict";

  const fs = require("fs");
  const os = require("os");
  const net = require("net");
  const path = require("path");
  const crypto = require("crypto");
  const childProcess = require("child_process");

  // Injected by scripts/build.js (release) or by the installer. The source tree
  // intentionally contains no Application ID: `npm run build` injects the
  // project-owned identity at release time from CI (OPENCORD_APP_ID), so no
  // credential is embedded in public source or documented per-user.
  //
  // The version is injected the same way. Installed copies must not read a
  // sibling VERSION file: plugins directories are shared with other plugins,
  // and a stale file there would misreport the running version.
  var BUILD_CLIENT_ID = "__OPENCORD_BUILD_APP_ID__";
  var PLUGIN_VERSION = "__OPENCORD_VERSION__";
  if (!PLUGIN_VERSION || PLUGIN_VERSION.indexOf("__OPENCORD_") === 0) PLUGIN_VERSION = "dev";

  var PLUGIN_ID = "opencord";
  var DISCORD_PORTAL_URL = "https://discord.com/developers/applications";
  var STORAGE_KEY = "opencordClientId";
  var PROTOCOL_VERSION = 1;
  var PLUGIN_MARKER = "// opencord — Discord Rich Presence for AI coding platforms";

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Identity and host registry                                          │
  // └─────────────────────────────────────────────────────────────────────┘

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
  var HOSTS = {
    opencode: HOST,
    claude: { id: "claude", label: "Claude Code", asset: "host_claude" },
    codex: { id: "codex", label: "Codex", asset: "host_codex" },
    gemini: { id: "gemini", label: "Gemini CLI", asset: "host_gemini" },
    antigravity: { id: "antigravity", label: "Antigravity", asset: "host_antigravity" },
  };
  // Fixed order used as a final arbitration tie-break. It is intentionally a
  // constant, not install order, so results are reproducible.
  var HOST_ORDER = ["opencode", "claude", "codex", "gemini", "antigravity"];

  function hostFor(id) {
    return Object.prototype.hasOwnProperty.call(HOSTS, id) ? HOSTS[id] : null;
  }

  function hostPriority(id) {
    var index = HOST_ORDER.indexOf(id);
    return index === -1 ? HOST_ORDER.length : index;
  }

  function hostState(title) {
    return hostStateFor(HOST, title);
  }

  function hostStateFor(host, title) {
    if (!title || title === host.label) return host.label;
    return host.label + " \u00b7 " + title;
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Shared text helpers                                                 │
  // └─────────────────────────────────────────────────────────────────────┘

  const MAX_TEXT_LEN = 128;

  function truncateText(value) {
    if (typeof value !== "string") return null;
    var s = value.replace(/\s+/g, " ").trim();
    if (!s) return null;
    if (s.length < 2) s = s + "\u00a0";
    if (s.length > MAX_TEXT_LEN) s = s.slice(0, MAX_TEXT_LEN - 3) + "...";
    return s;
  }

  function sanitizeTool(value) {
    if (typeof value !== "string") return null;
    var s = value.trim();
    if (!s) return null;
    if (s.length > 64) s = s.slice(0, 64);
    // Host tool identifiers are names, not paths. Reject separators that can
    // make an arbitrary tool label carry a filesystem location.
    if (!/^[A-Za-z0-9_.-]+$/.test(s)) return null;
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

  function withoutAssets(activity) {
    if (!activity) return null;
    var copy = {};
    for (var key in activity) {
      if (key !== "assets") copy[key] = activity[key];
    }
    return copy;
  }

  var TOOL_LABELS = {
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

  function toolLabel(name) {
    if (!name) return "";
    return TOOL_LABELS[name] || name;
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Local core endpoint and protocol                                    │
  // └─────────────────────────────────────────────────────────────────────┘

  function userHash() {
    var user = process.env.USERNAME || process.env.USER || "user";
    return crypto
      .createHash("sha256")
      .update(os.homedir() + "|" + user)
      .digest("hex")
      .slice(0, 10);
  }

  // One endpoint per user. Named pipe on Windows, unix domain socket elsewhere.
  function coreEndpoint() {
    if (process.env.OPENCORD_CORE_ENDPOINT) return process.env.OPENCORD_CORE_ENDPOINT;
    var hash = userHash();
    if (process.platform === "win32") return "\\\\.\\pipe\\opencord-core-v1-" + hash;
    var dir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    return path.join(dir, "opencord-core-v1-" + hash + ".sock");
  }

  var EVENT_KINDS = [
    "session.start",
    "session.end",
    "session.title",
    "session.working",
    "session.tool",
    "session.tool.end",
    "session.resumed",
    "session.waiting",
    "session.idle",
  ];

  // Closed-schema validation. Anything not named here is dropped before it can
  // reach the core, let alone Discord. Prompts, paths, filenames, tool
  // arguments and secrets are never part of the accepted shape.
  function validateEvent(msg) {
    if (!msg || typeof msg !== "object") return { ok: false, error: "invalid event" };
    if (!hostFor(msg.host)) return { ok: false, error: "unknown host" };
    if (EVENT_KINDS.indexOf(msg.event) === -1) return { ok: false, error: "unknown event" };
    if (typeof msg.sessionId !== "string" || !msg.sessionId || msg.sessionId.length > 200 ||
        /[\\/\r\n]/.test(msg.sessionId)) {
      return { ok: false, error: "invalid sessionId" };
    }
    var value = {
      host: msg.host,
      event: msg.event,
      sessionId: msg.sessionId,
      at: Number.isFinite(msg.at) ? msg.at : Date.now(),
      seq: Number.isFinite(msg.seq) ? Math.floor(msg.seq) : Date.now(),
    };
    var title = truncateText(msg.title);
    if (title) value.title = title;
    var tool = sanitizeTool(msg.tool);
    if (tool) value.tool = tool;
    return { ok: true, value: value };
  }

  function validateClientMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return { ok: false, error: "invalid message" };
    }
    if (msg.v !== PROTOCOL_VERSION) return { ok: false, error: "unsupported protocol version" };
    if (typeof msg.type !== "string") return { ok: false, error: "missing type" };
    return { ok: true, value: msg };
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
  // Discord can delay READY when several clients hold IPC sockets at once.
  // The core is the only Opencord client, but other Rich Presence apps may
  // still be running; wait long enough that a slow-but-valid handshake is not
  // killed and retried in a loop.
  const HANDSHAKE_TIMEOUT_MS = 20000;
  const ACK_TIMEOUT_MS = 10000;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;

  let nonceCounter = 0;
  function nextNonce() {
    nonceCounter += 1;
    return String(nonceCounter) + "-" + Date.now();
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
      self.teardown();
      self.scheduleReconnect();
    }, HANDSHAKE_TIMEOUT_MS);
    if (this.handshakeTimer.unref) this.handshakeTimer.unref();

    this.sendFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId }).catch(function (err) {
      self.lastError = "Handshake write failed: " + err.message;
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
      this.stages.activity = entry.activity ? "acked" : "cleared";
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
  // │ Deterministic arbitration                                           │
  // └─────────────────────────────────────────────────────────────────────┘

  // Higher rank wins. Waiting-for-input is the most actionable state, then a
  // running tool, then a working turn, then idle.
  var STATUS_RANK = { waiting: 4, tool: 3, working: 2, idle: 1 };

  // Stable, order-independent selection. Given the same set of sessions, the
  // result never depends on event arrival order. Ties: older session first,
  // then fixed host order, then lexicographic session key.
  function pickSession(sessions) {
    var live = [];
    for (var i = 0; i < sessions.length; i++) {
      if (sessions[i] && sessions[i].active !== false) live.push(sessions[i]);
    }
    if (!live.length) return null;
    live.sort(function (a, b) {
      var ra = STATUS_RANK[a.status] || 0;
      var rb = STATUS_RANK[b.status] || 0;
      if (ra !== rb) return rb - ra;
      var sa = Number.isFinite(a.startedAt) ? a.startedAt : 0;
      var sb = Number.isFinite(b.startedAt) ? b.startedAt : 0;
      if (sa !== sb) return sa - sb;
      var pa = hostPriority(a.host);
      var pb = hostPriority(b.host);
      if (pa !== pb) return pa - pb;
      if (a.key < b.key) return -1;
      if (a.key > b.key) return 1;
      return 0;
    });
    return live[0];
  }

  function activityForSession(session) {
    var host = hostFor(session.host) || HOST;
    var details;
    if (session.status === "waiting") details = "Waiting for input";
    else if (session.status === "tool") details = "Using " + toolLabel(session.tool);
    else if (session.status === "working") details = "Working";
    else details = "Idle";
    return buildActivity({
      details: details,
      state: hostStateFor(host, session.title),
      start: session.startedAt || Date.now(),
      assets: { large_image: host.asset, large_text: host.label },
    });
  }

  function idleActivity(hosts, since) {
    if (!hosts.length) return null;
    var chosen = hosts.slice().sort(function (a, b) {
      return hostPriority(a.id) - hostPriority(b.id);
    })[0];
    return buildActivity({
      details: "Idle",
      state: chosen.label,
      start: since || Date.now(),
      assets: { large_image: chosen.asset, large_text: chosen.label },
    });
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Core daemon                                                         │
  // └─────────────────────────────────────────────────────────────────────┘

  const MAX_LINE_BYTES = 64 * 1024;
  const PROBE_TIMEOUT_MS = 900;

  function probeCore(endpoint, timeoutMs) {
    endpoint = endpoint || coreEndpoint();
    return new Promise(function (resolve) {
      var settled = false;
      var buffer = "";
      var socket = net.createConnection(endpoint);
      var timer = setTimeout(function () { finish(null); }, timeoutMs || PROBE_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch {}
        resolve(value);
      }

      socket.once("connect", function () {
        try {
          socket.write(JSON.stringify({ v: PROTOCOL_VERSION, type: "status", nonce: "probe" }) + "\n");
        } catch {
          finish(null);
        }
      });
      socket.on("data", function (chunk) {
        buffer += chunk.toString("utf8");
        var newline = buffer.indexOf("\n");
        if (newline === -1) return;
        try {
          var msg = JSON.parse(buffer.slice(0, newline));
          if (msg && msg.type === "status") finish(msg.data || null);
        } catch {}
      });
      socket.once("error", function () { finish(null); });
      socket.once("close", function () { finish(null); });
    });
  }

  function OpencordCore(options) {
    options = options || {};
    this.version = PLUGIN_VERSION;
    this.endpoint = options.endpoint || coreEndpoint();
    var envId = isApplicationId(process.env.OPENCORD_CORE_IDENTITY)
      ? process.env.OPENCORD_CORE_IDENTITY.trim()
      : null;
    this.clientId = options.clientId || envId || null;
    this.identitySource = options.identitySource || (this.clientId ? "configured" : "none");
    if (!this.clientId) {
      var resolved = resolveClientId({ buildId: BUILD_CLIENT_ID, storedId: null });
      if (resolved.id) {
        this.clientId = resolved.id;
        this.identitySource = resolved.source;
      }
    }

    this.server = null;
    this.connections = new Map(); // id -> { socket, host, pid, version }
    this.nextConnectionId = 1;
    this.sessions = new Map();
    this.rpc = null;
    this.startedAt = Date.now();
    this.paused = false;
    this.testUntil = 0;
    this.testActivity = null;
    this.lastEvent = null;
    this.lastActivityKey = null;
    this.assetState = Object.create(null);
    this.duplicate = false;
    this.existingStatus = null;
    this.stopping = false;
    this.stopPromise = null;
    this.ownsEndpoint = false;
    this.timers = new Set();
    this.idleSince = Date.now();
    this.hookMode = false;
    this.idleShutdownTimer = null;
    this.logFile = options.logFile || null;
  }

  OpencordCore.prototype.log = function (message) {
    var line = "[opencord core v" + this.version + "] " + message;
    try { console.log(line); } catch {}
    if (this.logFile) {
      try { fs.appendFileSync(this.logFile, line + "\n"); } catch {}
    }
  };

  OpencordCore.prototype.setTimer = function (fn, ms) {
    var self = this;
    var timer = setTimeout(function () {
      self.timers.delete(timer);
      if (!self.stopping) fn();
    }, ms);
    if (timer.unref) timer.unref();
    this.timers.add(timer);
    return timer;
  };

  OpencordCore.prototype.start = async function () {
    var existing = await probeCore(this.endpoint, 500);
    if (existing) {
      this.duplicate = true;
      this.existingStatus = existing;
      return this;
    }
    await this.listen();
    if (this.duplicate) return this;
    this.startRPC();
    return this;
  };

  OpencordCore.prototype.listen = async function () {
    var self = this;
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        await this.listenOnce();
        return;
      } catch (err) {
        if (err && err.code === "EADDRINUSE") {
          var existing = await probeCore(this.endpoint, 500);
          if (existing) {
            this.duplicate = true;
            this.existingStatus = existing;
            return;
          }
          // A stale unix socket can linger after a crash. Remove it once and
          // retry; on Windows a busy pipe means a live owner, so do not touch it.
          if (process.platform !== "win32" && attempt === 0) {
            try { fs.unlinkSync(this.endpoint); } catch {}
            continue;
          }
        }
        throw err;
      }
    }
    throw new Error("Could not listen on " + this.endpoint);
  };

  OpencordCore.prototype.listenOnce = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var server = net.createServer(function (socket) { self.handleSocket(socket); });
      server.once("error", function (err) {
        try { server.close(); } catch {}
        reject(err);
      });
      server.listen(self.endpoint, function () {
        server.removeAllListeners("error");
        server.on("error", function (err) { self.log("core server error: " + err.message); });
        self.server = server;
        self.ownsEndpoint = true;
        if (process.platform !== "win32") {
          try { fs.chmodSync(self.endpoint, 0o600); } catch {}
        }
        resolve();
      });
    });
  };

  OpencordCore.prototype.startRPC = function () {
    if (!this.clientId || this.stopping) return;
    var self = this;
    if (this.rpc) {
      var old = this.rpc;
      this.rpc = null;
      try { old.disconnect(); } catch {}
    }
    var rpc = new OpencordRPC(this.clientId);
    this.rpc = rpc;
    rpc.onReady = function () {
      self.lastActivityKey = null;
      self.reconcile(true);
    };
    rpc.onError = function (err) {
      self.log("Discord error: " + err.message);
    };
    rpc.onDisconnect = function () {
      self.lastActivityKey = null;
    };
    rpc.connect();
  };

  OpencordCore.prototype.configureIdentity = function (clientId, source) {
    if (!isApplicationId(clientId)) return false;
    this.clientId = clientId.trim();
    this.identitySource = source || "configured";
    this.lastActivityKey = null;
    this.startRPC();
    return true;
  };

  OpencordCore.prototype.handleSocket = function (socket) {
    var self = this;
    if (this.idleShutdownTimer) {
      clearTimeout(this.idleShutdownTimer);
      this.timers.delete(this.idleShutdownTimer);
      this.idleShutdownTimer = null;
    }
    var conn = {
      id: this.nextConnectionId++,
      socket: socket,
      host: null,
      pid: null,
      version: null,
      ephemeral: false,
      buffer: "",
    };
    this.connections.set(conn.id, conn);

    socket.setNoDelay(true);
    socket.on("data", function (chunk) {
      conn.buffer += chunk.toString("utf8");
      if (conn.buffer.length > MAX_LINE_BYTES * 4) {
        try { socket.destroy(); } catch {}
        return;
      }
      var newline;
      while ((newline = conn.buffer.indexOf("\n")) !== -1) {
        var line = conn.buffer.slice(0, newline);
        conn.buffer = conn.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        var msg;
        try { msg = JSON.parse(line); } catch {
          self.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: "invalid JSON" });
          continue;
        }
        try { self.handleMessage(conn, msg); } catch (err) {
          self.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: err.message });
        }
      }
    });
    socket.on("error", function () {});
    socket.on("close", function () { self.dropConnection(conn); });
  };

  OpencordCore.prototype.sendTo = function (conn, msg) {
    try {
      conn.socket.write(JSON.stringify(msg) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  OpencordCore.prototype.scheduleIdleShutdown = function () {
    if (!this.hookMode || this.stopping || this.connections.size || this.sessions.size || this.idleShutdownTimer) return;
    var self = this;
    this.idleShutdownTimer = this.setTimer(function () {
      self.idleShutdownTimer = null;
      if (!self.connections.size && !self.sessions.size) self.stop().catch(function () {});
    }, 2 * 60 * 1000);
  };

  OpencordCore.prototype.dropConnection = function (conn) {
    if (!this.connections.has(conn.id)) return;
    this.connections.delete(conn.id);
    var self = this;
    Array.from(this.sessions.values()).forEach(function (session) {
      if (session.conn !== conn) return;
      if (conn.ephemeral) {
        // Hook invocations are short-lived processes. Keep their session state
        // between invocations; SessionEnd removes it, while this bounded expiry
        // is a safety net for hosts that terminate without a lifecycle event.
        session.conn = null;
        var key = session.key;
        var lastEventAt = session.lastEventAt;
        self.setTimer(function () {
          var current = self.sessions.get(key);
          if (current && current.conn === null && current.lastEventAt === lastEventAt) {
            self.sessions.delete(key);
            self.reconcile();
            self.scheduleIdleShutdown();
          }
        }, 4 * 60 * 60 * 1000);
      } else {
        self.sessions.delete(session.key);
      }
    });
    try { conn.socket.destroy(); } catch {}
    if (!this.connections.size) this.idleSince = Date.now();
    this.reconcile();
    this.scheduleIdleShutdown();
  };

  OpencordCore.prototype.handleMessage = function (conn, msg) {
    var check = validateClientMessage(msg);
    if (!check.ok) {
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: check.error });
      return;
    }
    var type = msg.type;

    if (type === "hello") {
      if (hostFor(msg.host)) conn.host = msg.host;
      conn.ephemeral = msg.ephemeral === true;
      if (conn.ephemeral) this.hookMode = true;
      if (Number.isFinite(msg.pid)) conn.pid = msg.pid;
      if (typeof msg.version === "string") conn.version = msg.version.slice(0, 32);
      if (!this.clientId && isApplicationId(msg.clientId)) {
        this.configureIdentity(msg.clientId, "adapter");
      }
      this.sendTo(conn, {
        v: PROTOCOL_VERSION,
        type: "welcome",
        coreVersion: this.version,
        protocol: PROTOCOL_VERSION,
        identitySource: this.identitySource,
        clientId: this.clientId || null,
      });
      this.reconcile(true);
      return;
    }

    if (type === "host.clear") {
      if (!hostFor(msg.host)) {
        this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: "unknown host", nonce: msg.nonce || null });
        return;
      }
      var clearedHost = msg.host;
      Array.from(this.sessions.values()).forEach(function (session) {
        if (session.host === clearedHost) this.sessions.delete(session.key);
      }, this);
      this.reconcile();
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "host.clear", ok: true, host: clearedHost, nonce: msg.nonce || null });
      return;
    }

    if (type === "status") {
      this.sendTo(conn, {
        v: PROTOCOL_VERSION,
        type: "status",
        nonce: msg.nonce || null,
        data: this.status(),
      });
      return;
    }

    if (type === "ping") {
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "pong", at: Date.now() });
      return;
    }

    if (type === "event") {
      if (!conn.host || !hostFor(conn.host)) {
        this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: "send hello before events" });
        return;
      }
      var event = validateEvent({
        v: msg.v,
        host: conn.host,
        event: msg.event,
        sessionId: msg.sessionId,
        title: msg.title,
        tool: msg.tool,
        at: msg.at,
        seq: msg.seq,
      });
      if (!event.ok) {
        this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: event.error, nonce: msg.nonce || null });
        return;
      }
      this.applyEvent(conn, event.value);
      if (msg.nonce) {
        this.sendTo(conn, { v: PROTOCOL_VERSION, type: "event", ok: true, nonce: msg.nonce });
      }
      return;
    }

    if (type === "sync") {
      if (!conn.host || !hostFor(conn.host)) {
        this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: "send hello before sync" });
        return;
      }
      this.applySnapshot(conn, msg);
      return;
    }

    if (type === "test") {
      var host = hostFor(conn.host) || HOST;
      this.testActivity = buildActivity({
        details: "Testing Opencord",
        state: hostStateFor(host, "Discord Rich Presence test"),
        start: Date.now(),
        assets: { large_image: host.asset, large_text: host.label },
      });
      this.testUntil = Date.now() + 5000;
      this.lastActivityKey = null;
      this.reconcile(true);
      this.setTimer(function () {
        this.testUntil = 0;
        this.testActivity = null;
        this.reconcile(true);
      }.bind(this), 5100);
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "test", ok: true, nonce: msg.nonce || null });
      return;
    }

    if (type === "pause") {
      this.paused = true;
      this.reconcile(true);
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "pause", ok: true, paused: true, nonce: msg.nonce || null });
      return;
    }

    if (type === "resume") {
      this.paused = false;
      this.lastActivityKey = null;
      this.reconcile(true);
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "resume", ok: true, paused: false, nonce: msg.nonce || null });
      return;
    }

    if (type === "configure") {
      var applied = this.configureIdentity(msg.clientId, "adapter");
      this.sendTo(conn, {
        v: PROTOCOL_VERSION,
        type: "configure",
        ok: applied,
        clientId: this.clientId || null,
        nonce: msg.nonce || null,
      });
      return;
    }

    if (type === "bye") {
      this.dropConnection(conn);
      return;
    }

    if (type === "shutdown") {
      this.sendTo(conn, { v: PROTOCOL_VERSION, type: "shutdown", ok: true });
      var self = this;
      setTimeout(function () { self.stop().catch(function () {}); }, 20);
      return;
    }

    this.sendTo(conn, { v: PROTOCOL_VERSION, type: "error", message: "unknown message type" });
  };

  OpencordCore.prototype.applyEvent = function (conn, value) {
    var key = value.host + ":" + value.sessionId;
    var session = this.sessions.get(key);

    if (value.event === "session.end") {
      if (session) this.sessions.delete(key);
      this.lastEvent = { event: value.event, host: value.host, at: value.at };
      this.reconcile();
      return;
    }

    // Duplicate or reordered event: never let an old event move the session
    // backwards or overwrite a newer state.
    if (session && value.seq <= session.lastSeq) return;

    if (!session) {
      session = {
        key: key,
        host: value.host,
        sessionId: value.sessionId,
        title: "",
        status: "idle",
        tool: null,
        startedAt: value.at,
        lastEventAt: value.at,
        lastSeq: 0,
        conn: conn,
        active: true,
      };
      this.sessions.set(key, session);
    }

    session.conn = conn;
    session.lastEventAt = value.at;
    if (value.title) session.title = value.title;

    var previous = session.status;
    switch (value.event) {
      case "session.start":
        session.status = "idle";
        session.tool = null;
        session.startedAt = value.at;
        break;
      case "session.title":
        break;
      case "session.working":
        session.status = "working";
        session.tool = null;
        if (previous === "idle") session.startedAt = value.at;
        break;
      case "session.tool":
        if (previous === "idle") session.startedAt = value.at;
        session.status = "tool";
        session.tool = value.tool || null;
        break;
      case "session.tool.end":
        session.status = "working";
        session.tool = null;
        break;
      case "session.resumed":
        session.status = "working";
        session.tool = null;
        break;
      case "session.waiting":
        if (previous === "idle") session.startedAt = value.at;
        session.status = "waiting";
        session.tool = null;
        break;
      case "session.idle":
        session.status = "idle";
        session.tool = null;
        break;
    }

    session.lastSeq = Math.max(session.lastSeq, value.seq);
    this.lastEvent = { event: value.event, host: value.host, at: value.at };
    this.reconcile();
  };

  OpencordCore.prototype.applySnapshot = function (conn, msg) {
    var host = hostFor(msg.host) ? msg.host : conn.host;
    if (!host) return;
    var list = Array.isArray(msg.sessions) ? msg.sessions.slice(0, 200) : [];
    var seen = Object.create(null);

    for (var i = 0; i < list.length; i++) {
      var raw = list[i];
      if (!raw || typeof raw.sessionId !== "string" || !raw.sessionId) continue;
      var status = ["idle", "working", "tool", "waiting"].indexOf(raw.status) !== -1 ? raw.status : "idle";
      var seq = Number.isFinite(raw.seq) ? Math.floor(raw.seq) : 0;
      var key = host + ":" + raw.sessionId;
      var existing = this.sessions.get(key);
      if (existing && seq < existing.lastSeq) continue;
      this.sessions.set(key, {
        key: key,
        host: host,
        sessionId: raw.sessionId,
        title: truncateText(raw.title) || "",
        status: status,
        tool: status === "tool" ? sanitizeTool(raw.tool) : null,
        startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
        lastEventAt: Date.now(),
        lastSeq: seq,
        conn: conn,
        active: true,
      });
      seen[key] = true;
    }

    var self = this;
    Array.from(this.sessions.values()).forEach(function (session) {
      if (session.conn === conn && session.host === host && !seen[session.key]) {
        self.sessions.delete(session.key);
      }
    });
    this.reconcile();
  };

  OpencordCore.prototype.status = function () {
    var selected = pickSession(Array.from(this.sessions.values()));
    var rpc = this.rpc;
    return {
      v: PROTOCOL_VERSION,
      version: this.version,
      pid: process.pid,
      endpoint: this.endpoint,
      uptimeMs: Date.now() - this.startedAt,
      paused: this.paused,
      identity: { source: this.identitySource, clientId: this.clientId || null },
      adapters: this.connections.size,
      sessions: this.sessions.size,
      selected: selected
        ? {
            host: selected.host,
            sessionId: selected.sessionId,
            title: selected.title,
            status: selected.status,
            tool: selected.tool,
          }
        : null,
      lastEvent: this.lastEvent,
      stages: {
        core: "running",
        discordEndpoint: rpc ? rpc.stages.endpoint : null,
        handshake: rpc ? (rpc.destroyed ? "stopped" : rpc.stages.handshake) : "not started",
        activity: rpc ? rpc.stages.activity : "none",
        visibility: "unverified",
        lastAckAt: rpc ? rpc.lastAckAt : 0,
        lastReject: rpc ? rpc.lastReject : null,
        lastError: rpc ? rpc.lastError : null,
      },
      hostImages: this.assetState,
    };
  };

  OpencordCore.prototype.reconcile = function (force) {
    if (this.stopping) return;
    var rpc = this.rpc;
    if (!rpc || !rpc.handshaked) return;

    var activity = null;
    if (!this.paused && (this.connections.size || this.sessions.size)) {
      if (this.testUntil > Date.now() && this.testActivity) {
        activity = this.testActivity;
      } else {
        var selected = pickSession(Array.from(this.sessions.values()));
        if (selected) {
          activity = activityForSession(selected);
        } else {
          var hosts = [];
          this.connections.forEach(function (conn) {
            var host = hostFor(conn.host);
            if (host) hosts.push(host);
          });
          activity = idleActivity(hosts, this.idleSince);
        }
      }
    }
    activity = allowlistActivity(activity);
    // Once Discord has rejected a host asset, keep sending the text-only
    // variant until the asset is uploaded; otherwise every state change would
    // repeat the same rejection.
    if (activity && activity.assets && activity.assets.large_image &&
        this.assetState[activity.assets.large_image] === "disabled") {
      activity = withoutAssets(activity);
    }

    var key = JSON.stringify(activity);
    if (!force && key === this.lastActivityKey) return;
    this.lastActivityKey = key;
    this.sendActivity(activity);
  };

  OpencordCore.prototype.sendActivity = function (activity) {
    var self = this;
    if (!this.rpc || !this.rpc.handshaked) return;

    function attempt(value, allowFallback) {
      return self.rpc.setActivity(value).then(function () {
        if (value && value.assets && value.assets.large_image) {
          self.assetState[value.assets.large_image] = "enabled";
        }
      }).catch(function (err) {
        var asset = value && value.assets && value.assets.large_image;
        if (allowFallback && asset && /invalid|asset|image/i.test(err.message)) {
          self.assetState[asset] = "disabled";
          self.log("host image '" + asset + "' rejected; retrying text-only");
          return attempt(withoutAssets(value), false);
        }
        if (self.lastActivityKey === JSON.stringify(activity)) self.lastActivityKey = null;
        self.log("activity not applied: " + err.message);
        throw err;
      });
    }

    attempt(activity, true).catch(function () {});
  };

  OpencordCore.prototype.stop = function () {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  };

  OpencordCore.prototype.stopInternal = async function () {
    if (this.stopping) return;
    this.stopping = true;
    this.timers.forEach(function (timer) { clearTimeout(timer); });
    this.timers.clear();

    var rpc = this.rpc;
    this.rpc = null;
    if (rpc) {
      try {
        if (rpc.handshaked) await rpc.setActivity(null).catch(function () {});
      } catch {}
      try { rpc.disconnect(); } catch {}
    }

    this.connections.forEach(function (conn) {
      try { conn.socket.destroy(); } catch {}
    });
    this.connections.clear();
    this.sessions.clear();

    if (this.server) {
      var server = this.server;
      this.server = null;
      await new Promise(function (resolve) {
        try { server.close(function () { resolve(); }); } catch { resolve(); }
        setTimeout(resolve, 500).unref();
      });
    }
    if (this.ownsEndpoint && process.platform !== "win32") {
      try { fs.unlinkSync(this.endpoint); } catch {}
    }
  };

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Adapter client                                                      │
  // └─────────────────────────────────────────────────────────────────────┘

  function coreLogPath() {
    return path.join(os.homedir(), ".opencord", "core.log");
  }

  function OpencordAdapter(options) {
    options = options || {};
    this.host = hostFor(options.host) || HOST;
    this.clientId = isApplicationId(options.clientId) ? options.clientId.trim() : null;
    this.endpoint = options.endpoint || coreEndpoint();
    this.autoCore = options.autoCore !== false;

    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.destroyed = false;
    this.buffer = "";
    this.seq = 0;
    this.sessions = new Map();
    this.pending = new Map();
    this.retryTimer = null;
    this.retryAttempt = 0;
    this.lastPong = 0;
    this.heartbeatTimer = null;
    this.connectingSocket = null;
    // If no core is running, the first adapter promotes itself to core owner
    // in this process. This avoids depending on a separate Node/Bun runtime,
    // which a compiled host binary may not provide.
    this.core = null;
    this.coreStarting = null;
    this.onError = null;
    this.onStatus = null;
  }

  OpencordAdapter.prototype.start = function () {
    if (this.destroyed || this.connected || this.connecting) return;
    this.tryConnect(0);
  };

  OpencordAdapter.prototype.tryConnect = function (attempt) {
    var self = this;
    if (this.destroyed || this.connected || this.connecting) return;
    this.connecting = true;

    var socket = net.createConnection(this.endpoint);
    this.connectingSocket = socket;
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      self.connecting = false;
      self.afterConnectFailure(attempt);
    }, 1000);
    if (timer.unref) timer.unref();

    socket.once("connect", function () {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      self.connecting = false;
      self.connectingSocket = null;
      self.attach(socket);
    });
    socket.once("error", function () {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      self.connecting = false;
      self.connectingSocket = null;
      self.afterConnectFailure(attempt);
    });
  };

  OpencordAdapter.prototype.afterConnectFailure = function (attempt) {
    var self = this;
    if (this.destroyed) return;

    // If no core answered, promote this adapter to the core owner. The core
    // refuses to double-listen, so a simultaneous promotion in another process
    // loses the race safely and just reconnects to the winner.
    this.becomeCore().then(function () {
      if (self.destroyed) return;
      var delay = Math.min(80 * Math.pow(1.6, attempt), 2000);
      if (self.retryTimer) clearTimeout(self.retryTimer);
      self.retryTimer = setTimeout(function () {
        self.retryTimer = null;
        self.tryConnect(attempt + 1);
      }, delay);
      if (self.retryTimer.unref) self.retryTimer.unref();
    });
  };

  OpencordAdapter.prototype.becomeCore = function () {
    var self = this;
    if (this.core) return Promise.resolve(this.core);
    if (this.coreStarting) return this.coreStarting;
    if (!this.autoCore || !this.clientId) return Promise.resolve(null);

    this.coreStarting = (async function () {
      var core = new OpencordCore({ endpoint: self.endpoint, clientId: self.clientId });
      try {
        await core.start();
      } catch {
        self.coreStarting = null;
        return null;
      }
      if (core.duplicate) {
        // Another process won the race; close our probe state and reconnect.
        try { await core.stop(); } catch {}
        self.coreStarting = null;
        return null;
      }
      self.core = core;
      self.coreStarting = null;
      return core;
    })();

    return this.coreStarting;
  };

  OpencordAdapter.prototype.attach = function (socket) {
    var self = this;
    this.socket = socket;
    this.connected = true;
    this.retryAttempt = 0;
    this.buffer = "";
    this.lastPong = Date.now();

    socket.setNoDelay(true);
    socket.on("data", function (chunk) { self.handleData(chunk); });
    socket.on("error", function () {});
    socket.on("close", function () {
      if (self.socket !== socket) return;
      self.connected = false;
      self.socket = null;
      if (self.heartbeatTimer) { clearInterval(self.heartbeatTimer); self.heartbeatTimer = null; }
      self.rejectAll(new Error("Opencord core disconnected"));
      if (!self.destroyed) self.afterConnectFailure(0);
    });

    this.send({
      v: PROTOCOL_VERSION,
      type: "hello",
      host: this.host.id,
      pid: process.pid,
      version: PLUGIN_VERSION,
      clientId: this.clientId,
    });

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(function () {
      if (!self.connected) return;
      if (Date.now() - self.lastPong > 30000) {
        try { self.socket.destroy(); } catch {}
        return;
      }
      self.send({ v: PROTOCOL_VERSION, type: "ping" });
    }, 15000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  };

  OpencordAdapter.prototype.handleData = function (chunk) {
    this.buffer += chunk.toString("utf8");
    var newline;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      var line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      var msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.handleMessage(msg);
    }
  };

  OpencordAdapter.prototype.handleMessage = function (msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "welcome") {
      this.send(this.syncMessage());
      return;
    }
    if (msg.type === "pong") {
      this.lastPong = Date.now();
      return;
    }
    if (msg.type === "error") {
      if (this.onError) {
        try { this.onError(new Error(msg.message || "Opencord core error")); } catch {}
      }
      return;
    }
    if (msg.nonce && this.pending.has(msg.nonce)) {
      var entry = this.pending.get(msg.nonce);
      this.pending.delete(msg.nonce);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.type === "status" && this.onStatus) {
        try { this.onStatus(msg.data || null); } catch {}
      }
      entry.resolve(msg);
    }
  };

  OpencordAdapter.prototype.send = function (msg) {
    if (!this.socket || !this.connected) return false;
    try {
      this.socket.write(JSON.stringify(msg) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  OpencordAdapter.prototype.request = function (type, extra) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!self.connected) {
        reject(new Error("Opencord core is not reachable"));
        return;
      }
      var nonce = "adapter-" + (++nonceCounter) + "-" + Date.now();
      var timer = setTimeout(function () {
        self.pending.delete(nonce);
        reject(new Error("Opencord core did not answer"));
      }, 2000);
      if (timer.unref) timer.unref();
      self.pending.set(nonce, { resolve: resolve, reject: reject, timer: timer });
      var msg = { v: PROTOCOL_VERSION, type: type, nonce: nonce };
      if (extra) {
        for (var key in extra) msg[key] = extra[key];
      }
      if (!self.send(msg)) {
        self.pending.delete(nonce);
        clearTimeout(timer);
        reject(new Error("Opencord core is not reachable"));
      }
    });
  };

  OpencordAdapter.prototype.rejectAll = function (err) {
    this.pending.forEach(function (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    });
    this.pending.clear();
  };

  OpencordAdapter.prototype.nextSeq = function () {
    this.seq += 1;
    return this.seq;
  };

  OpencordAdapter.prototype.sendEvent = function (kind, sessionId, fields) {
    var msg = {
      v: PROTOCOL_VERSION,
      type: "event",
      host: this.host.id,
      event: kind,
      sessionId: sessionId,
      at: Date.now(),
      seq: this.nextSeq(),
    };
    if (fields) {
      if (fields.title !== undefined) msg.title = fields.title;
      if (fields.tool !== undefined) msg.tool = fields.tool;
    }
    this.send(msg);
    return msg.seq;
  };

  OpencordAdapter.prototype.touch = function (sessionId, patch) {
    var session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId: sessionId,
        title: "",
        status: "idle",
        tool: null,
        startedAt: Date.now(),
        seq: 0,
      };
      this.sessions.set(sessionId, session);
    }
    if (patch) {
      for (var key in patch) session[key] = patch[key];
    }
    session.seq = this.seq + 1;
    return session;
  };

  OpencordAdapter.prototype.sessionStart = function (sessionId, title) {
    this.sessions.set(sessionId, {
      sessionId: sessionId,
      title: title || "",
      status: "idle",
      tool: null,
      startedAt: Date.now(),
      seq: this.seq + 1,
    });
    return this.sendEvent("session.start", sessionId, { title: title || "" });
  };

  OpencordAdapter.prototype.sessionEnd = function (sessionId) {
    this.sessions.delete(sessionId);
    return this.sendEvent("session.end", sessionId);
  };

  OpencordAdapter.prototype.sessionTitle = function (sessionId, title) {
    if (!this.sessions.has(sessionId)) return;
    this.touch(sessionId, { title: title || "" });
    return this.sendEvent("session.title", sessionId, { title: title || "" });
  };

  OpencordAdapter.prototype.working = function (sessionId) {
    var session = this.touch(sessionId, { status: "working", tool: null });
    return this.sendEvent("session.working", sessionId, { title: session.title });
  };

  OpencordAdapter.prototype.tool = function (sessionId, name) {
    var session = this.touch(sessionId, { status: "tool", tool: name || null });
    return this.sendEvent("session.tool", sessionId, { title: session.title, tool: name });
  };

  OpencordAdapter.prototype.toolEnd = function (sessionId) {
    if (!this.sessions.has(sessionId)) return;
    this.touch(sessionId, { status: "working", tool: null });
    return this.sendEvent("session.tool.end", sessionId);
  };

  OpencordAdapter.prototype.resume = function (sessionId) {
    if (!this.sessions.has(sessionId)) return;
    this.touch(sessionId, { status: "working", tool: null });
    return this.sendEvent("session.resumed", sessionId);
  };

  OpencordAdapter.prototype.waiting = function (sessionId) {
    var session = this.touch(sessionId, { status: "waiting", tool: null });
    return this.sendEvent("session.waiting", sessionId, { title: session.title });
  };

  OpencordAdapter.prototype.idle = function (sessionId) {
    if (!this.sessions.has(sessionId)) return;
    this.touch(sessionId, { status: "idle", tool: null });
    return this.sendEvent("session.idle", sessionId);
  };

  OpencordAdapter.prototype.syncMessage = function () {
    var list = [];
    this.sessions.forEach(function (session) {
      list.push({
        sessionId: session.sessionId,
        title: session.title,
        status: session.status,
        tool: session.tool,
        startedAt: session.startedAt,
        seq: session.seq,
      });
    });
    return { v: PROTOCOL_VERSION, type: "sync", host: this.host.id, sessions: list };
  };

  OpencordAdapter.prototype.status = async function () {
    var reply = await this.request("status");
    return reply.data || null;
  };

  OpencordAdapter.prototype.test = async function () {
    return this.request("test");
  };

  OpencordAdapter.prototype.pause = async function () {
    return this.request("pause");
  };

  OpencordAdapter.prototype.resumeCore = async function () {
    return this.request("resume");
  };

  OpencordAdapter.prototype.configure = async function (clientId) {
    if (!isApplicationId(clientId)) throw new Error("Invalid Application ID");
    this.clientId = clientId.trim();
    return this.request("configure", { clientId: this.clientId });
  };

  OpencordAdapter.prototype.stop = function () {
    this.destroyed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.connectingSocket) {
      try { this.connectingSocket.destroy(); } catch {}
      this.connectingSocket = null;
    }
    if (this.socket) {
      this.send({ v: PROTOCOL_VERSION, type: "bye" });
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    this.connected = false;
    this.rejectAll(new Error("Opencord adapter stopped"));
    this.sessions.clear();

    // If this adapter owned the core, shut it down too. Otherwise a host
    // plugin reload would leave an orphaned core (running the old code and
    // reporting the old version) serving the newly loaded plugin.
    var core = this.core;
    this.core = null;
    this.coreStarting = null;
    if (core) core.stop().catch(function () {});
  };

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Status formatting                                                   │
  // └─────────────────────────────────────────────────────────────────────┘

  function formatTime(ms) {
    if (!ms) return "-";
    try { return new Date(ms).toLocaleTimeString(); } catch { return "-"; }
  }

  function describeCoreStatus(status) {
    if (!status) return "local core: not running";
    var lines = [
      "local core: running (pid " + status.pid + ", v" + status.version + ")",
      "adapters: " + status.adapters,
      "sessions: " + status.sessions +
        (status.selected
          ? " (selected: " + status.selected.host + "/" + status.selected.sessionId + ")"
          : ""),
    ];
    if (status.lastEvent) {
      lines.push("host event observed: " + status.lastEvent.event + " @ " + formatTime(status.lastEvent.at));
    } else {
      lines.push("host event observed: none yet");
    }
    var stages = status.stages || {};
    lines.push("Discord endpoint: " + (stages.discordEndpoint || "not found"));
    lines.push("handshake: " + (stages.handshake || "idle"));
    lines.push(
      "activity: " + (stages.activity || "none") +
      (stages.lastAckAt ? " @ " + formatTime(stages.lastAckAt) : "")
    );
    lines.push("visibility: " + (stages.visibility || "unverified"));
    if (stages.lastReject) lines.push("last rejection: " + stages.lastReject.message);
    if (stages.lastError) lines.push("last error: " + stages.lastError);
    if (status.paused) lines.push("paused: yes — presence cleared until resumed");
    return lines.join("\n");
  }

  function hostImageLine(status, host) {
    var state = status && status.hostImages ? status.hostImages[host.asset] : null;
    if (state === "disabled") {
      return "disabled — upload asset '" + host.asset + "' to the Discord app";
    }
    return "enabled (" + host.asset + ")";
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ OpenCode plugin                                                     │
  // └─────────────────────────────────────────────────────────────────────┘

  function setup(ctx) {
    var storedClientId = null;
    var identitySource = "none";
    var configured = false;
    var adapter = null;
    var setupShown = false;
    var lastEvent = null;
    var knownSessions = new Map(); // sessionID -> { parentID }
    var controller = new AbortController();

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
        startAdapter(resolved.id);
      } else if (!setupShown) {
        setupShown = true;
        showSetupNotice();
      }
    })();

    function startAdapter(clientId) {
      if (adapter) adapter.stop();
      adapter = new OpencordAdapter({ host: HOST.id, clientId: clientId });
      adapter.onError = function (err) {
        console.warn("[opencord v" + PLUGIN_VERSION + "] " + err.message);
      };
      adapter.start();
    }

    function stopAdapter() {
      if (adapter) {
        adapter.stop();
        adapter = null;
      }
    }

    function showSetupNotice() {
      console.warn(
        "\n[opencord v" + PLUGIN_VERSION + "] Discord Rich Presence — no identity in this build.\n" +
        "  Release builds include the project identity; users need no setup.\n" +
        "  Engineering/source build: /opencord setup <YourClientID> or set OPENCORD_CLIENT_ID.\n" +
        "  (Get a test app at " + DISCORD_PORTAL_URL + " — not required for release builds.)\n"
      );
    }

    function ensureSession(sessionID, title) {
      if (!sessionID) return false;
      if (knownSessions.has(sessionID)) return true;
      // Sessions that arrive after the plugin loaded (for example after a
      // /reload) are adopted only when the host gives us a top-level session.
      knownSessions.set(sessionID, { parentID: null });
      if (adapter) adapter.sessionStart(sessionID, title || HOST.label);
      return true;
    }

    function handleEvent(event) {
      var type = event.type;
      var data = event.data || {};
      var sessionID = data.sessionID;
      lastEvent = { type: type, at: Date.now() };

      switch (type) {
        case "session.created":
          if (data.parentID) {
            knownSessions.set(sessionID, { parentID: data.parentID });
            return;
          }
          knownSessions.set(sessionID, { parentID: null });
          if (adapter) adapter.sessionStart(sessionID, data.title || HOST.label);
          break;

        case "session.deleted":
          if (!knownSessions.has(sessionID)) return;
          knownSessions.delete(sessionID);
          if (adapter) adapter.sessionEnd(sessionID);
          break;

        case "session.renamed":
          if (!knownSessions.has(sessionID)) return;
          if (data.title && adapter) adapter.sessionTitle(sessionID, data.title);
          break;

        case "session.execution.started":
          if (!ensureSession(sessionID, data.title)) return;
          if (data.title && adapter) adapter.sessionTitle(sessionID, data.title);
          if (adapter) adapter.working(sessionID);
          break;

        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
        case "session.idle":
          if (!knownSessions.has(sessionID)) return;
          if (adapter) adapter.idle(sessionID);
          break;

        case "session.tool.called":
          if (!ensureSession(sessionID)) return;
          if (adapter) adapter.tool(sessionID, data.id || data.tool || null);
          break;

        case "session.tool.success":
        case "session.tool.failed":
          if (!knownSessions.has(sessionID)) return;
          if (adapter) adapter.toolEnd(sessionID);
          break;

        case "permission.asked":
          if (!ensureSession(sessionID)) return;
          if (adapter) adapter.waiting(sessionID);
          break;

        case "permission.replied":
          if (!knownSessions.has(sessionID)) return;
          if (adapter) adapter.resume(sessionID);
          break;
      }
    }

    (async function () {
      try {
        for await (var event of ctx.event.subscribe({ signal: controller.signal })) {
          if (!event || !event.type) continue;
          try { handleEvent(event); } catch {} // never throw into OpenCode
        }
      } catch {}
    })();

    function formatStatus(status) {
      var identityMsg = configured
        ? identitySource + (storedClientId ? " (ID: " + storedClientId + ")" : "")
        : "not configured";
      var lines = [
        "Opencord: " + (configured ? "✅ identity ready" : "❌ no identity"),
        "identity: " + identityMsg,
        "host image: " + hostImageLine(status, HOST),
      ];
      if (status) {
        lines.push(describeCoreStatus(status));
      } else {
        lines.push("local core: unreachable");
        lines.push(
          "host event observed: " +
          (lastEvent ? lastEvent.type + " @ " + formatTime(lastEvent.at) : "none observed yet")
        );
        lines.push("handshake: not started");
        lines.push("activity: none");
        lines.push("visibility: unverified");
        lines.push("hint: restart OpenCode or run `node opencord.js doctor`");
      }
      return lines.join("\n");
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
                startAdapter(clientId);
                if (adapter) {
                  try { await adapter.configure(clientId); } catch {}
                }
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
              var status = null;
              if (adapter) {
                try { status = await adapter.status(); } catch {}
              }
              var hint = configured ? "" : "\nRelease builds include the identity; source builds: /opencord setup <ClientID>.";
              await reply(formatStatus(status) + hint);
              return;
            }

            if (action === "enable") {
              if (!configured) {
                await reply("❌ No Discord identity in this build. Release builds include it; source builds: /opencord setup <ClientID>.");
                return;
              }
              if (!adapter) startAdapter(storedClientId);
              try { if (adapter) await adapter.resumeCore(); } catch {}
              await reply("✅ Opencord enabled. Run /opencord status to confirm READY.");
              return;
            }

            if (action === "disable") {
              if (adapter) {
                try { await adapter.pause(); } catch {}
              }
              stopAdapter();
              await reply("✅ Opencord disabled and presence cleared. /opencord enable reconnects.");
              return;
            }

            if (action === "test") {
              if (!configured) {
                await reply("❌ No Discord identity in this build. Release builds include it; source builds: /opencord setup <ClientID>.");
                return;
              }
              if (!adapter) startAdapter(storedClientId);
              var testStatus = null;
              try { testStatus = await adapter.status(); } catch {}
              var stages = testStatus && testStatus.stages ? testStatus.stages : {};
              if (stages.handshake !== "ready") {
                await reply("⚠️ Not READY yet. Opencord is connecting — run /opencord status in a few seconds.");
                return;
              }
              try {
                await adapter.test();
                await reply(
                  "✅ Discord acknowledged the test activity" +
                  (stages.handshake === "ready" ? " (nonce-matched)" : "") + ".\n" +
                  "Visibility: unverified — check your profile. An acknowledgement is not proof of rendering."
                );
              } catch (err) {
                await reply("❌ Discord did not acknowledge the test activity: " + err.message +
                  "\nTry restarting Discord, then /opencord enable.");
              }
              return;
            }

            await reply(
              "Opencord commands:\n" +
              "  /opencord setup <ClientID>   — Engineering override (source builds only)\n" +
              "  /opencord status             — Show identity and delivery stages\n" +
              "  /opencord enable             — Connect to Discord\n" +
              "  /opencord disable            — Disconnect and clear presence\n" +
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
      stopAdapter();
    };
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ CLI and installer                                                   │
  // └─────────────────────────────────────────────────────────────────────┘

  var HOOK_EVENTS = {
    claude: {
      SessionStart: "session.start",
      SessionEnd: "session.end",
      UserPromptSubmit: "session.working",
      PreToolUse: "session.tool",
      PostToolUse: "session.tool.end",
      PermissionRequest: "session.waiting",
      Stop: "session.idle",
      Notification: "session.waiting",
    },
    codex: {
      SessionStart: "session.start",
      SessionEnd: "session.end",
      UserPromptSubmit: "session.working",
      PreToolUse: "session.tool",
      PostToolUse: "session.tool.end",
      PermissionRequest: "session.waiting",
      Stop: "session.idle",
      Interrupt: "session.idle",
    },
    gemini: {
      SessionStart: "session.start",
      SessionEnd: "session.end",
      BeforeAgent: "session.working",
      BeforeTool: "session.tool",
      AfterTool: "session.tool.end",
      AfterAgent: "session.idle",
    },
    antigravity: {
      SessionStart: "session.start",
      PreInvocation: "session.working",
      PreToolUse: "session.tool",
      PostToolUse: "session.tool.end",
      Stop: "session.idle",
    },
  };

  function userHome() {
    return process.env.OPENCORD_HOME || os.homedir();
  }

  function hookSessionId(host, payload) {
    var id = payload.session_id || payload.sessionId || payload.conversationId ||
      (host === "gemini" ? process.env.GEMINI_SESSION_ID : null);
    if (typeof id !== "string") return null;
    id = id.trim();
    return id && id.length <= 200 ? id : null;
  }

  // Deliberately only reads event name, session identity, and tool name. Prompt,
  // transcript, cwd, workspace, tool arguments/results, and file paths are never
  // copied into a normalized event.
  function normalizeHookEvent(host, payload) {
    if (!hostFor(host) || host === "opencode" || !payload || typeof payload !== "object") return null;
    var eventName = payload.hook_event_name || payload.hookEventName || payload.event;
    if (typeof eventName !== "string") return null;
    var kind = HOOK_EVENTS[host] && HOOK_EVENTS[host][eventName];
    if (!kind) return null;
    if (host === "claude" && eventName === "Notification" &&
        payload.notification_type !== "permission_prompt") return null;
    var sessionId = hookSessionId(host, payload);
    if (!sessionId) return null;
    var result = { host: host, kind: kind, sessionId: sessionId };
    var tool = null;
    if (host === "claude" || host === "codex") tool = payload.tool_name;
    else if (payload.toolCall && typeof payload.toolCall === "object") tool = payload.toolCall.name;
    else tool = payload.tool_name || payload.toolName;
    if (kind === "session.tool") {
      var safeTool = sanitizeTool(tool);
      if (safeTool) result.tool = safeTool;
    }
    return result;
  }

  function hookOutput(host, eventName) {
    if (host === "antigravity" && (eventName === "PreToolUse" || eventName === "Stop")) {
      return JSON.stringify({ decision: "allow" });
    }
    if (host === "antigravity" || host === "gemini" || host === "codex") return "{}";
    return "";
  }

  function hookCommand(host) {
    function quote(value) { return '"' + String(value).replace(/"/g, '\\"') + '"'; }
    var runtime = process.execPath;
    var script = path.join(userHome(), ".opencord", "opencord.js");
    return quote(runtime) + " " + quote(script) + " hook " + host;
  }

  function hookConfigPath(host) {
    var home = userHome();
    if (host === "claude") return path.join(home, ".claude", "settings.json");
    if (host === "codex") return path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "hooks.json");
    if (host === "gemini") return path.join(home, ".gemini", "settings.json");
    if (host === "antigravity") return path.join(home, ".gemini", "config", "hooks.json");
    return null;
  }

  function readJsonObject(file) {
    if (!fs.existsSync(file)) return {};
    var value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("expected a JSON object in " + file);
    }
    return value;
  }

  function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    var temp = file + ".opencord-" + process.pid + ".tmp";
    var mode = 0o600;
    try { if (fs.existsSync(file)) mode = fs.statSync(file).mode & 0o777; } catch {}
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: mode });
    try { fs.renameSync(temp, file); } catch (err) {
      try { fs.unlinkSync(temp); } catch {}
      throw err;
    }
  }

  function commandIsOurs(value, host) {
    return !!(value && typeof value.command === "string" &&
      value.command.indexOf(" hook " + host) !== -1 && value.command.indexOf("opencord.js") !== -1);
  }

  function mergeHookConfig(host, operation) {
    var file = hookConfigPath(host);
    var config = readJsonObject(file);
    var original = JSON.stringify(config);
    var events = HOOK_EVENTS[host];
    var command = hookCommand(host);
    var changed = false;

    if (host === "antigravity") {
      if (config.opencord !== undefined && (!config.opencord || typeof config.opencord !== "object" || Array.isArray(config.opencord))) {
        throw new Error("existing opencord hook entry is not an object");
      }
      if (operation === "remove") {
        if (Object.prototype.hasOwnProperty.call(config, "opencord")) {
          delete config.opencord;
          changed = true;
        }
      } else {
        var block = config.opencord && typeof config.opencord === "object" ? config.opencord : {};
        block.enabled = operation !== "disable";
        Object.keys(events).forEach(function (name) {
          var hook = { type: "command", command: command, timeout: 3 };
          if (name === "PreToolUse" || name === "PostToolUse") {
            block[name] = [{ matcher: "*", hooks: [hook] }];
          } else {
            block[name] = [hook];
          }
        });
        config.opencord = block;
        changed = true;
      }
    } else {
      if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks))) {
        if (operation === "remove") return { changed: false, file: file };
        throw new Error("hooks setting is not an object");
      }
      if (!config.hooks) config.hooks = {};
      Object.keys(events).forEach(function (name) {
        if (config.hooks[name] !== undefined && !Array.isArray(config.hooks[name])) {
          throw new Error("hooks." + name + " is not an array");
        }
        var groups = Array.isArray(config.hooks[name]) ? config.hooks[name] : [];
        var next = [];
        var found = false;
        groups.forEach(function (group) {
          if (!group || !Array.isArray(group.hooks)) { next.push(group); return; }
          var nested = [];
          group.hooks.forEach(function (entry) {
            if (commandIsOurs(entry, host) || (host === "gemini" && entry && entry.name === "opencord")) {
              if (operation === "remove") { changed = true; return; }
              if (!found) {
                var replacement = host === "gemini"
                  ? { name: "opencord", type: "command", command: command, timeout: 5000 }
                  : { type: "command", command: command, timeout: 3 };
                nested.push(replacement);
                found = true;
                changed = true;
              }
              return;
            }
            nested.push(entry);
          });
          if (nested.length || group.hooks.length === 0) {
            var copy = Object.assign({}, group, { hooks: nested });
            next.push(copy);
          } else changed = true;
        });
        if (operation !== "remove" && !found) {
          var handler = host === "gemini"
            ? { name: "opencord", type: "command", command: command, timeout: 5000 }
            : { type: "command", command: command, timeout: 3 };
          next.push({ hooks: [handler] });
          changed = true;
        }
        if (next.length) config.hooks[name] = next;
        else delete config.hooks[name];
      });
      if (operation === "remove" && Object.keys(config.hooks).length === 0) delete config.hooks;
    }

    changed = JSON.stringify(config) !== original;
    if (changed) writeJsonAtomic(file, config);
    return { changed: changed, file: file };
  }

  function hasHookDefinition(value, host) {
    if (Array.isArray(value)) return value.some(function (item) { return hasHookDefinition(item, host); });
    if (!value || typeof value !== "object") return false;
    if (commandIsOurs(value, host) || (host === "gemini" && value.name === "opencord")) return true;
    return Object.keys(value).some(function (key) { return hasHookDefinition(value[key], host); });
  }

  function isHookInstalled(host) {
    try {
      var config = readJsonObject(hookConfigPath(host));
      return host === "antigravity"
        ? !!config.opencord
        : hasHookDefinition(config.hooks, host);
    } catch { return false; }
  }

  function detectedHookHosts() {
    var home = userHome();
    var hosts = [];
    if (fs.existsSync(path.join(home, ".claude"))) hosts.push("claude");
    if (fs.existsSync(process.env.CODEX_HOME || path.join(home, ".codex"))) hosts.push("codex");
    if (fs.existsSync(path.join(home, ".gemini", "settings.json"))) hosts.push("gemini");
    if (fs.existsSync(path.join(home, ".antigravity")) || fs.existsSync(path.join(home, ".gemini", "antigravity"))) {
      hosts.push("antigravity");
    }
    return hosts;
  }

  function disabledHostsPath() {
    return path.join(userHome(), ".opencord", "disabled-hosts.json");
  }

  function isHostDisabled(host) {
    try {
      var values = JSON.parse(fs.readFileSync(disabledHostsPath(), "utf8"));
      return Array.isArray(values) && values.indexOf(host) !== -1;
    } catch { return false; }
  }

  function setHostDisabled(host, disabled) {
    var file = disabledHostsPath();
    var values = [];
    try { values = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (!Array.isArray(values)) values = [];
    values = values.filter(function (value) { return value !== host; });
    if (disabled) values.push(host);
    if (values.length) writeJsonAtomic(file, values);
    else if (fs.existsSync(file)) fs.unlinkSync(file);
  }

  async function sendHookEvent(event) {
    var endpoint = coreEndpoint();
    var status = await probeCore(endpoint, 300);
    if (!status) {
      var child = childProcess.spawn(process.execPath, [__filename, "--core"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      for (var attempt = 0; attempt < 20 && !status; attempt++) {
        await new Promise(function (resolve) { setTimeout(resolve, 50); });
        status = await probeCore(endpoint, 300);
      }
    }
    if (!status) return false;

    return new Promise(function (resolve) {
      var settled = false;
      var buffer = "";
      var nonce = "hook-" + process.pid + "-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex");
      var socket = net.createConnection(endpoint);
      var timer = setTimeout(function () { finish(false); }, 1800);
      function finish(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch {}
        resolve(ok);
      }
      socket.on("data", function (chunk) {
        buffer += chunk.toString("utf8");
        var newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          var line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          var reply;
          try { reply = JSON.parse(line); } catch { continue; }
          if (reply.nonce === nonce && reply.type === "event") finish(reply.ok === true);
          else if (reply.nonce === nonce && reply.type === "error") finish(false);
        }
      });
      socket.once("connect", function () {
        socket.write(JSON.stringify({
          v: PROTOCOL_VERSION,
          type: "hello",
          host: event.host,
          pid: process.pid,
          version: PLUGIN_VERSION,
          ephemeral: true,
        }) + "\n");
        socket.write(JSON.stringify({
          v: PROTOCOL_VERSION,
          type: "event",
          nonce: nonce,
          event: event.kind,
          sessionId: event.sessionId,
          tool: event.tool,
          at: Date.now(),
          seq: Date.now() * 1000 + Math.floor(Math.random() * 1000),
        }) + "\n");
      });
      socket.once("error", function () { finish(false); });
    });
  }

  async function runHook(host, inputText) {
    var eventName = null;
    var payload;
    try { payload = JSON.parse(inputText || "{}"); } catch { return hookOutput(host, null); }
    eventName = payload && (payload.hook_event_name || payload.hookEventName || payload.event);
    var output = hookOutput(host, eventName);
    if (!HOOK_EVENTS[host] || isHostDisabled(host)) return output;
    var event = normalizeHookEvent(host, payload);
    if (!event) return output;
    try { await sendHookEvent(event); } catch {}
    return output;
  }

  function detectOpenCodeConfigDirs() {
    var home = os.homedir();
    if (process.env.OPENCORD_OPENCODE_CONFIG) {
      return [path.resolve(process.env.OPENCORD_OPENCODE_CONFIG)];
    }
    var candidates = [];
    if (process.env.XDG_CONFIG_HOME) candidates.push(path.join(process.env.XDG_CONFIG_HOME, "opencode"));
    candidates.push(path.join(home, ".config", "opencode"));
    if (process.platform === "win32" && process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, "opencode"));
    }
    if (process.platform === "darwin") {
      candidates.push(path.join(home, "Library", "Application Support", "opencode"));
    }

    var unique = [];
    var existing = [];
    candidates.forEach(function (dir) {
      var normalized = path.resolve(dir);
      if (unique.indexOf(normalized) !== -1) return;
      unique.push(normalized);
      try {
        if (fs.statSync(normalized).isDirectory()) existing.push(normalized);
      } catch {}
    });
    // If OpenCode has never run, install into the standard location rather
    // than inventing a second one.
    return existing.length ? existing : [path.join(home, ".config", "opencode")];
  }

  function embeddedPlugin(version) {
    var source = fs.readFileSync(__filename, "utf8");
    // Pin the version at install time so the copied file does not need a
    // sibling VERSION file in a plugins directory shared with other plugins.
    return source.replace(/var PLUGIN_VERSION = "[^"]*";/, 'var PLUGIN_VERSION = "' + version + '";');
  }

  function codexHooksPolicy() {
    var file = path.join(process.env.CODEX_HOME || path.join(userHome(), ".codex"), "config.toml");
    if (!fs.existsSync(file)) return null;
    var source = fs.readFileSync(file, "utf8");
    var section = "";
    var featuresDisabled = false;
    var managedOnly = false;
    source.split(/\r?\n/).forEach(function (line) {
      var header = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (header) { section = header[1].trim(); return; }
      if (/^\s*hooks\s*=\s*false\s*(?:#.*)?$/i.test(line) && section === "features") featuresDisabled = true;
      if (/^\s*allow_managed_hooks_only\s*=\s*true\s*(?:#.*)?$/i.test(line) && section === "") managedOnly = true;
    });
    if (featuresDisabled) return "Codex hooks disabled by config policy";
    if (managedOnly) return "Codex is restricted to managed hooks; user hooks will not run";
    return null;
  }

  function installHookAdapters(operation) {
    var rows = [];
    detectedHookHosts().forEach(function (host) {
      var label = hostFor(host).label;
      try {
        var policy = host === "codex" && operation !== "remove" ? codexHooksPolicy() : null;
        if (policy) {
          rows.push({ host: label, status: "blocked by policy: " + policy, path: hookConfigPath(host) });
          return;
        }
        var result = mergeHookConfig(host, operation || "install");
        if (operation === "remove") {
          setHostDisabled(host, false);
          rows.push({ host: label, status: result.changed ? "removed" : "not installed", path: result.file });
        } else {
          setHostDisabled(host, false);
          var status = host === "codex"
            ? (result.changed ? "configured; version unverified; review/trust required in Codex /hooks" : "unchanged; version unverified; review/trust in /hooks if needed")
            : host === "antigravity"
              ? (result.changed ? "configured, but unsupported pending version + visible E2E verification" : "unchanged; still unsupported pending version + visible E2E verification")
              : (result.changed ? "configured; host version and visible E2E verification pending" : "unchanged; host version and visible E2E verification pending");
          rows.push({ host: label, status: status, path: result.file });
        }
      } catch (err) {
        rows.push({ host: label, status: "failed: " + err.message, path: hookConfigPath(host) });
      }
    });
    return rows;
  }

  function installPlugin(options) {
    options = options || {};
    var version = PLUGIN_VERSION;
    var source = embeddedPlugin(version);
    var dirs = detectOpenCodeConfigDirs();
    var rows = [];
    if (!options.skipHooks) {
      var hookDir = path.join(userHome(), ".opencord");
      var hookClient = path.join(hookDir, "opencord.js");
      try {
        fs.mkdirSync(hookDir, { recursive: true });
        if (fs.existsSync(hookClient) &&
            fs.readFileSync(hookClient, "utf8").indexOf(PLUGIN_MARKER) === -1) {
          rows.push({ host: "Hook runtime", status: "skipped (target is not an Opencord file)", path: hookClient });
          return rows;
        } else {
          fs.writeFileSync(hookClient, source);
          rows.push({ host: "Hook runtime", status: "installed v" + version, path: hookClient });
        }
      } catch (err) {
        rows.push({ host: "Hook runtime", status: "failed: " + err.message, path: hookClient });
        return rows;
      }
    }

    dirs.forEach(function (dir) {
      var pluginsDir = path.join(dir, "plugins");
      var target = path.join(pluginsDir, "opencord.js");
      var status;
      try {
        fs.mkdirSync(pluginsDir, { recursive: true });
        if (fs.existsSync(target)) {
          var current = fs.readFileSync(target, "utf8");
          if (current === source && !options.force) {
            status = "unchanged";
          } else {
            fs.writeFileSync(target, source);
            status = "updated";
          }
        } else {
          fs.writeFileSync(target, source);
          status = "installed";
        }
        rows.push({ host: "OpenCode", status: status, path: target });
      } catch (err) {
        rows.push({ host: "OpenCode", status: "failed: " + err.message, path: target });
      }
    });

    if (!options.skipHooks) {
      rows = rows.concat(installHookAdapters("install"));
      rows.push({ host: "ChatGPT chat/plugin", status: "unsupported (no local session lifecycle API; MCP is not a presence transport)", path: "" });
    }
    return rows;
  }

  function uninstallPlugin(options) {
    options = options || {};
    var dirs = detectOpenCodeConfigDirs();
    var rows = [];
    if (!options.skipHooks) {
      rows = rows.concat(installHookAdapters("remove"));
      var hookClient = path.join(userHome(), ".opencord", "opencord.js");
      try {
        if (fs.existsSync(hookClient) && fs.readFileSync(hookClient, "utf8").indexOf(PLUGIN_MARKER) !== -1) {
          fs.unlinkSync(hookClient);
          rows.push({ host: "Hook runtime", status: "removed", path: hookClient });
        }
      } catch (err) {
        rows.push({ host: "Hook runtime", status: "failed: " + err.message, path: hookClient });
      }
    }
    dirs.forEach(function (dir) {
      var target = path.join(dir, "plugins", "opencord.js");
      try {
        if (!fs.existsSync(target)) {
          rows.push({ host: "OpenCode", status: "not installed", path: target });
          return;
        }
        var content = fs.readFileSync(target, "utf8");
        if (content.indexOf(PLUGIN_MARKER) === -1) {
          rows.push({ host: "OpenCode", status: "skipped (not an Opencord file)", path: target });
          return;
        }
        fs.unlinkSync(target);
        rows.push({ host: "OpenCode", status: "removed", path: target });
      } catch (err) {
        rows.push({ host: "OpenCode", status: "failed: " + err.message, path: target });
      }
    });
    return rows;
  }

  function printRows(rows) {
    var width = 0;
    rows.forEach(function (row) {
      width = Math.max(width, row.host.length);
    });
    rows.forEach(function (row) {
      var line = "  " + row.host + new Array(width - row.host.length + 3).join(" ") + row.status;
      if (row.path) line += "  " + row.path;
      console.log(line);
    });
  }

  function oneShot(endpoint, message) {
    return new Promise(function (resolve) {
      var settled = false;
      var buffer = "";
      var socket = net.createConnection(endpoint);
      var timer = setTimeout(function () { finish(null); }, PROBE_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch {}
        resolve(value);
      }
      socket.once("connect", function () {
        try { socket.write(JSON.stringify(message) + "\n"); } catch { finish(null); }
      });
      socket.on("data", function (chunk) {
        buffer += chunk.toString("utf8");
        var newline = buffer.indexOf("\n");
        if (newline === -1) return;
        try { finish(JSON.parse(buffer.slice(0, newline))); } catch { finish(null); }
      });
      socket.once("error", function () { finish(null); });
      socket.once("close", function () { finish(null); });
    });
  }

  async function runCore() {
    var core = new OpencordCore({ logFile: coreLogPath() });
    try {
      await core.start();
    } catch (err) {
      core.log("failed to start: " + err.message);
      process.exit(1);
    }
    if (core.duplicate) {
      console.log("[opencord] core already running on " + core.endpoint);
      process.exit(0);
    }
    core.log("listening on " + core.endpoint + " (identity: " + core.identitySource + ")");

    var stopping = false;
    function shutdown() {
      if (stopping) return;
      stopping = true;
      core.stop().then(function () { process.exit(0); }, function () { process.exit(0); });
      var force = setTimeout(function () { process.exit(0); }, 2000);
      if (force.unref) force.unref();
    }
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("uncaughtException", function (err) {
      core.log("uncaught: " + err.message);
    });
  }

  async function cli(argv) {
    var cmd = argv[0] || "help";
    var endpoint = coreEndpoint();

    if (cmd === "--core" || cmd === "core") {
      await runCore();
      return;
    }

    if (cmd === "hook") {
      var hookHost = argv[1];
      if (!HOOK_EVENTS[hookHost]) process.exitCode = 2;
      else {
        var hookResult = await runHook(hookHost, fs.readFileSync(0, "utf8"));
        if (hookResult) process.stdout.write(hookResult + "\n");
      }
      return;
    }

    if (cmd === "disable" || cmd === "enable") {
      var targetHost = argv[1];
      if (!HOOK_EVENTS[targetHost]) {
        console.error("host must be one of: claude, codex, gemini, antigravity");
        process.exitCode = 2;
        return;
      }
      setHostDisabled(targetHost, cmd === "disable");
      var clearedReply = cmd === "disable"
        ? await oneShot(endpoint, { v: PROTOCOL_VERSION, type: "host.clear", host: targetHost, nonce: "disable-" + Date.now() })
        : null;
      console.log(hostFor(targetHost).label + " adapter: " + (cmd === "disable" ? "disabled" : "enabled") +
        (clearedReply && clearedReply.ok ? " (existing presence cleared)" : ""));
      return;
    }

    if (cmd === "install" || cmd === "repair") {
      var openCodeOnly = argv[1] === "opencode";
      if (argv[1] && !openCodeOnly) {
        console.error("The optional install scope is `opencode`.");
        process.exitCode = 2;
        return;
      }
      var rows = installPlugin({ force: cmd === "repair", skipHooks: openCodeOnly });
      console.log("Opencord " + (cmd === "repair" ? "repair" : "install") +
        (openCodeOnly ? " (OpenCode only):" : ":"));
      printRows(rows);
      if (openCodeOnly) {
        console.log("\nReload OpenCode with /reload.");
      } else {
        console.log("\nRestart/reload each detected host, then complete any host trust review.");
        console.log("Codex hooks require review in /hooks. Presence acknowledgement is separate from visible Discord rendering.");
        console.log("Antigravity remains unqualified until a named version range and visible end-to-end test pass.");
        console.log("Presence starts automatically; no Discord app or ID entry is needed in release builds.");
      }
      return;
    }

    if (cmd === "uninstall") {
      var openCodeUninstall = argv[1] === "opencode";
      if (argv[1] && !openCodeUninstall) {
        console.error("The optional uninstall scope is `opencode`.");
        process.exitCode = 2;
        return;
      }
      var removed = uninstallPlugin({ skipHooks: openCodeUninstall });
      var response = openCodeUninstall ? null : await oneShot(endpoint, { v: PROTOCOL_VERSION, type: "shutdown" });
      console.log("Opencord uninstall" + (openCodeUninstall ? " (OpenCode only):" : ":"));
      printRows(removed);
      if (!openCodeUninstall) {
        console.log(response ? "\nLocal core stopped; presence cleared." : "\nLocal core was not running.");
      }
      return;
    }

    if (cmd === "status") {
      var status = await probeCore(endpoint);
      if (!status) {
        console.log("local core: not running");
        console.log("hint: open OpenCode or run `node opencord.js install opencode`");
        process.exitCode = 1;
        return;
      }
      console.log(describeCoreStatus(status));
      return;
    }

    if (cmd === "stop") {
      var reply = await oneShot(endpoint, { v: PROTOCOL_VERSION, type: "shutdown" });
      console.log(reply ? "local core: stopped" : "local core: not running");
      return;
    }

    if (cmd === "doctor") {
      console.log("Opencord doctor");
      console.log("  version: " + PLUGIN_VERSION);
      console.log("  core endpoint: " + endpoint);
      console.log("  core log: " + coreLogPath());
      var dirs = detectOpenCodeConfigDirs();
      dirs.forEach(function (dir) {
        var target = path.join(dir, "plugins", "opencord.js");
        console.log("  OpenCode config: " + dir + (fs.existsSync(target) ? " (plugin installed)" : " (plugin missing)"));
      });
      detectedHookHosts().forEach(function (host) {
        var state = isHookInstalled(host) ? "configured" : "not configured";
        if (isHostDisabled(host)) state += ", disabled";
        state += ", qualification pending";
        console.log("  " + hostFor(host).label + " hooks: " + state + " — " + hookConfigPath(host));
      });
      var doctorStatus = await probeCore(endpoint);
      console.log("\n" + describeCoreStatus(doctorStatus));
      if (!doctorStatus) {
        console.log("next: run `node opencord.js install opencode`, then reload OpenCode.");
      } else if (doctorStatus.stages && doctorStatus.stages.handshake !== "ready") {
        console.log("next: start Discord desktop, then reopen OpenCode.");
      } else if (doctorStatus.stages && doctorStatus.stages.activity === "rejected") {
        console.log("next: read the rejection above; a missing host asset falls back to text-only automatically.");
      }
      return;
    }

    console.log(
      "Opencord v" + PLUGIN_VERSION + "\n\n" +
      "Commands:\n" +
      "  install [opencode]  Install the plugin (optionally OpenCode only)\n" +
      "  repair [opencode]   Repair the plugin (optionally OpenCode only)\n" +
      "  uninstall [opencode] Remove adapters or only the OpenCode plugin\n" +
      "  status       Query the local core (stages, sessions, activity)\n" +
      "  stop         Stop the local core and clear presence\n" +
      "  doctor       Show install, endpoint, and core diagnostics\n" +
      "  disable HOST Disable one hook adapter (claude/codex/gemini/antigravity)\n" +
      "  enable HOST  Re-enable one hook adapter\n"
    );
  }

  function isMain() {
    try {
      if (require.main === module) return true;
      if (!process.argv[1]) return false;
      return path.resolve(process.argv[1]) === __filename;
    } catch {
      return false;
    }
  }

  // ┌─────────────────────────────────────────────────────────────────────┐
  // │ Exports                                                             │
  // └─────────────────────────────────────────────────────────────────────┘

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
    OpencordCore: OpencordCore,
    OpencordAdapter: OpencordAdapter,
    buildActivity: buildActivity,
    allowlistActivity: allowlistActivity,
    candidatePipes: candidatePipes,
    resolveClientId: resolveClientId,
    isApplicationId: isApplicationId,
    HOST: HOST,
    HOSTS: HOSTS,
    hostFor: hostFor,
    hostState: hostState,
    hostStateFor: hostStateFor,
    pickSession: pickSession,
    activityForSession: activityForSession,
    validateEvent: validateEvent,
    validateClientMessage: validateClientMessage,
    coreEndpoint: coreEndpoint,
    probeCore: probeCore,
    describeCoreStatus: describeCoreStatus,
    installPlugin: installPlugin,
    uninstallPlugin: uninstallPlugin,
    installHookAdapters: installHookAdapters,
    mergeHookConfig: mergeHookConfig,
    detectedHookHosts: detectedHookHosts,
    normalizeHookEvent: normalizeHookEvent,
    runHook: runHook,
    sendHookEvent: sendHookEvent,
    detectOpenCodeConfigDirs: detectOpenCodeConfigDirs,
    BUILD_CLIENT_ID: BUILD_CLIENT_ID,
    PLUGIN_VERSION: PLUGIN_VERSION,
    PROTOCOL_VERSION: PROTOCOL_VERSION,
  };

  module.exports = pluginExport;

  if (isMain()) {
    cli(process.argv.slice(2)).catch(function (err) {
      console.error("[opencord] " + err.message);
      process.exit(1);
    });
  }
})();
