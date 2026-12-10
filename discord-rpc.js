// Discord Rich Presence IPC client for OpenCode.
// Connects to Discord's local IPC pipe and sends SET_ACTIVITY / CLEAR_ACTIVITY frames.
//
// Pipe locations:
//   Windows:  \\.\pipe\discord-ipc-0  ...  \\.\pipe\discord-ipc-9
//   Linux:    $XDG_RUNTIME_DIR/discord-ipc-0  (or ~/.config/discord/discord-ipc-0)
//   macOS:    ~/Library/Application Support/discord/discord-ipc-0
//
// Frame format (little-endian):
//   [4 bytes opcode][4 bytes length][N bytes JSON payload]
//
// Opcodes:
//   0 = HANDSHAKE   {"v":1,"client_id":"..."}
//   1 = DISPATCH    (events from Discord)
//   2 = ACTIVITY    SET_ACTIVITY / CLEAR_ACTIVITY

import net from "node:net";

const OP_HANDSHAKE = 0;
const OP_DISPATCH = 1;
const OP_ACTIVITY = 2;

// How many pipe indices to try on each platform.
const MAX_PIPE_INDEX = 10;

// Reconnect backoff (ms).
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// Frame write timeout.
const WRITE_TIMEOUT_MS = 5000;

let nonceCounter = 0;
function nextNonce() {
  nonceCounter += 1;
  return String(nonceCounter);
}

function candidatePipes() {
  const platform = process.platform;

  if (platform === "win32") {
    const pipes = [];
    for (let i = 0; i < MAX_PIPE_INDEX; i++) {
      pipes.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    }
    return pipes;
  }

  // Linux / macOS
  const pipes = [];

  // Linux: XDG_RUNTIME_DIR
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg) {
    for (let i = 0; i < MAX_PIPE_INDEX; i++) {
      pipes.push(`${xdg}/discord-ipc-${i}`);
    }
  }

  // Linux fallback: ~/.config/discord/discord-ipc-*
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (home) {
    for (let i = 0; i < MAX_PIPE_INDEX; i++) {
      pipes.push(`${home}/.config/discord/discord-ipc-${i}`);
    }
  }

  // macOS
  if (home) {
    for (let i = 0; i < MAX_PIPE_INDEX; i++) {
      pipes.push(`${home}/Library/Application Support/discord/discord-ipc-${i}`);
    }
  }

  return pipes;
}

export class DiscordRPC {
  constructor(clientId, { onReady, onError } = {}) {
    this.clientId = clientId;
    this.onReady = onReady;
    this.onError = onError;

    this.socket = null;
    this.connected = false;
    this.handshaked = false;
    this.connecting = false;
    this.destroyed = false;

    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.writeTimer = null;

    // Pending activity to (re)apply once connected.
    this.pendingActivity = null;
  }

  connect() {
    if (this.destroyed || this.connecting || this.connected) return;
    this.connecting = true;
    this.attemptNextPipe(0);
  }

  attemptNextPipe(index) {
    if (this.destroyed || this.connected) {
      this.connecting = false;
      return;
    }
    const pipes = candidatePipes();
    if (index >= pipes.length) {
      // Exhausted all pipes; schedule a reconnect.
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    const pipePath = pipes[index];

    const socket = net.createConnection(pipePath);
    let resolved = false;

    const onConnect = () => {
      if (resolved) return;
      resolved = true;
      this.attachSocket(socket);
    };

    const onError = (err) => {
      if (resolved) return;
      resolved = true;
      socket.destroy();
      // Try the next pipe index.
      this.attemptNextPipe(index + 1);
    };

    const onTimeout = () => {
      if (resolved) return;
      resolved = true;
      socket.destroy();
      this.attemptNextPipe(index + 1);
    };

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.setTimeout(WRITE_TIMEOUT_MS);
    socket.once("timeout", onTimeout);
  }

  attachSocket(socket) {
    this.socket = socket;
    this.connected = true;
    this.connecting = false;
    this.reconnectAttempt = 0;

    socket.setNoDelay(true);

    socket.on("data", (chunk) => this.handleData(chunk));
    socket.on("error", (err) => {
      this.onError?.(err);
      this.teardown();
      this.scheduleReconnect();
    });
    socket.on("close", () => {
      if (this.destroyed) return;
      this.teardown();
      this.scheduleReconnect();
    });
    socket.on("timeout", () => socket.destroy());

    // Perform handshake.
    this.sendFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId })
      .then(() => {
        this.handshaked = true;
        this.onReady?.();
        // Apply any pending activity.
        if (this.pendingActivity) {
          const activity = this.pendingActivity;
          this.pendingActivity = null;
          this.setActivity(activity);
        }
      })
      .catch((err) => {
        this.onError?.(err);
        this.teardown();
        this.scheduleReconnect();
      });
  }

  handleData(chunk) {
    // Discord may coalesce multiple frames in one TCP chunk. Parse all complete frames.
    let offset = 0;
    while (offset + 8 <= chunk.length) {
      const opcode = chunk.readInt32LE(offset);
      const length = chunk.readInt32LE(offset + 4);
      const end = offset + 8 + length;
      if (end > chunk.length) break; // incomplete frame — wait for more data
      const payloadBytes = chunk.subarray(offset + 8, end);
      let payload = null;
      try {
        payload = JSON.parse(payloadBytes.toString("utf8"));
      } catch {
        payload = { raw: payloadBytes.toString("utf8") };
      }
      this.handleFrame(opcode, payload);
      offset = end;
    }
  }

  handleFrame(opcode, payload) {
    if (opcode === OP_DISPATCH) {
      const evt = payload && payload.evt;
      if (evt === "ERROR") {
        const msg = payload && payload.data && payload.data.message
          ? payload.data.message
          : "Discord IPC error";
        this.onError?.(new Error(msg));
      }
      if (evt === "READY") {
        this.onReady?.();
      }
      return;
    }
    // Other opcodes (e.g., ACTIVITY response) are fire-and-forget for our use.
  }

  sendFrame(opcode, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.connected) {
        reject(new Error("Discord RPC not connected"));
        return;
      }
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      const frame = Buffer.alloc(8 + body.length);
      frame.writeInt32LE(opcode, 0);
      frame.writeInt32LE(body.length, 4);
      body.copy(frame, 8);

      const timer = setTimeout(() => {
        reject(new Error("Discord RPC write timed out"));
      }, WRITE_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      this.socket.write(frame, (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      });
    });
  }

  setActivity(activity) {
    if (!this.handshaked) {
      // Defer until handshake completes.
      this.pendingActivity = activity;
      this.connect();
      return;
    }
    const cmd = activity ? "SET_ACTIVITY" : "CLEAR_ACTIVITY";
    const payload = {
      cmd,
      args: activity
        ? { activity, pid: process.pid }
        : { pid: process.pid },
      nonce: nextNonce(),
    };
    void this.sendFrame(OP_ACTIVITY, payload).catch(() => {
      // Ignore send failures; reconnect logic handles recovery.
    });
  }

  clearActivity() {
    this.setActivity(null);
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    this.connected = false;
    this.handshaked = false;
    this.socket = null;
    this.connecting = false;

    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, Math.min(this.reconnectAttempt, 6)),
      RECONNECT_MAX_MS
    );
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 7);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed) this.connect();
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  teardown() {
    this.connected = false;
    this.handshaked = false;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
  }

  disconnect() {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearActivity();
    this.teardown();
  }
}
