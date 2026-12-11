"use strict";

// Phase 3 tests: single-owner core, adapter protocol, deterministic
// arbitration, stale-event handling, asset fallback, and installer idempotence.
// They run against a fake Discord pipe and never touch the real Discord client.

const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const plugin = require("../opencord.js");
const {
  OpencordCore,
  OpencordAdapter,
  pickSession,
  validateEvent,
  validateClientMessage,
  probeCore,
  installPlugin,
  uninstallPlugin,
  PROTOCOL_VERSION,
  PLUGIN_VERSION,
  normalizeHookEvent,
  sendHookEvent,
  installHookAdapters,
} = plugin.__test;

const TEST_ID = "123456789012345678";

function makeEndpoint(label) {
  const id = process.pid + "-" + label + "-" + crypto.randomBytes(4).toString("hex");
  return process.platform === "win32"
    ? "\\\\.\\pipe\\opencord-test-" + id
    : path.join(os.tmpdir(), "opencord-test-" + id + ".sock");
}

function frame(op, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function readyFrame() {
  return { cmd: "DISPATCH", evt: "READY", nonce: null, data: { v: 1 } };
}

function startFakeDiscord(pipe, onFrame) {
  const server = net.createServer((sock) => {
    let buffer = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const op = buffer.readInt32LE(0);
        const length = buffer.readInt32LE(4);
        if (buffer.length < 8 + length) break;
        const payload = JSON.parse(buffer.slice(8, 8 + length).toString("utf8"));
        buffer = buffer.slice(8 + length);
        onFrame({ sock, op, payload, send: (o, p) => sock.write(frame(o, p)) });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    function tick() {
      let value;
      try { value = check(); } catch {}
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) {
        return reject(new Error("timed out waiting for condition"));
      }
      setTimeout(tick, 10);
    }
    tick();
  });
}

function autoDiscord(activities, options) {
  const opts = options || {};
  return ({ op, payload, send }) => {
    if (op === 0) {
      send(1, readyFrame());
      return;
    }
    if (op === 1 && payload.cmd === "SET_ACTIVITY") {
      const activity = payload.args.activity || null;
      activities.push(activity);
      if (opts.rejectAssetOnce && activity && activity.assets && !opts.rejected) {
        opts.rejected = true;
        send(1, {
          cmd: "SET_ACTIVITY",
          evt: "ERROR",
          nonce: payload.nonce,
          data: { code: 4000, message: "Invalid activity: invalid asset" },
        });
        return;
      }
      send(1, { cmd: "SET_ACTIVITY", evt: null, nonce: payload.nonce, data: activity || {} });
    }
  };
}

async function withCore(handler, fn) {
  const discordPipe = makeEndpoint("discord");
  const coreEndpoint = makeEndpoint("core");
  const previousIpc = process.env.OPENCORD_IPC_PATH;
  process.env.OPENCORD_IPC_PATH = discordPipe;
  const server = await startFakeDiscord(discordPipe, handler);
  const core = new OpencordCore({ endpoint: coreEndpoint, clientId: TEST_ID });
  try {
    await core.start();
    await waitFor(() => core.status().stages.handshake === "ready");
    return await fn(core, coreEndpoint);
  } finally {
    await core.stop();
    if (previousIpc === undefined) delete process.env.OPENCORD_IPC_PATH;
    else process.env.OPENCORD_IPC_PATH = previousIpc;
    await closeServer(server);
  }
}

function rawClient(endpoint) {
  const socket = net.createConnection(endpoint);
  let buffer = "";
  return new Promise((resolve, reject) => {
    socket.once("connect", () => {
      resolve({
        socket,
        send(msg) { socket.write(JSON.stringify(msg) + "\n"); },
        request(msg, matchType) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("no reply")), 2000);
            function onData(chunk) {
              buffer += chunk.toString("utf8");
              let newline;
              while ((newline = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                let parsed;
                try { parsed = JSON.parse(line); } catch { continue; }
                if (parsed.type === matchType) {
                  clearTimeout(timer);
                  socket.off("data", onData);
                  res(parsed);
                  return;
                }
              }
            }
            socket.on("data", onData);
            socket.write(JSON.stringify(msg) + "\n");
          });
        },
      });
    });
    socket.once("error", reject);
  });
}

test("arbitration is deterministic and order-independent", () => {
  const base = Date.now();
  const sessions = [
    { key: "opencode:a", host: "opencode", status: "idle", startedAt: base + 30 },
    { key: "opencode:b", host: "opencode", status: "tool", startedAt: base + 10 },
    { key: "claude:c", host: "claude", status: "tool", startedAt: base + 5 },
    { key: "codex:d", host: "codex", status: "waiting", startedAt: base + 40 },
  ];
  assert.equal(pickSession(sessions).key, "codex:d");

  const working = sessions.filter((s) => s.status === "tool");
  assert.equal(pickSession(working).key, "claude:c", "older session wins within a status");

  const shuffled = [sessions[2], sessions[0], sessions[3], sessions[1]];
  assert.equal(pickSession(shuffled).key, "codex:d");

  const tie = [
    { key: "claude:z", host: "claude", status: "working", startedAt: base },
    { key: "opencode:z", host: "opencode", status: "working", startedAt: base },
    { key: "codex:z", host: "codex", status: "working", startedAt: base },
  ];
  assert.equal(pickSession(tie).key, "opencode:z", "fixed host order breaks the tie");
  assert.equal(pickSession([]), null);
});

test("event validation drops unknown hosts, events, and extra fields", () => {
  const good = validateEvent({
    host: "opencode",
    event: "session.tool",
    sessionId: "s1",
    title: "Auth refactor",
    tool: "read",
    at: 5,
    seq: 9,
    prompt: "SECRET",
    filePath: "C:/secret/path",
  });
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    host: "opencode",
    event: "session.tool",
    sessionId: "s1",
    title: "Auth refactor",
    tool: "read",
    at: 5,
    seq: 9,
  });
  assert.equal(JSON.stringify(good.value).includes("SECRET"), false);

  assert.equal(validateEvent({ host: "unknown", event: "session.start", sessionId: "s1" }).ok, false);
  assert.equal(validateEvent({ host: "opencode", event: "prompt.sent", sessionId: "s1" }).ok, false);
  assert.equal(validateEvent({ host: "opencode", event: "session.start", sessionId: "" }).ok, false);
  assert.equal(validateEvent({ host: "opencode", event: "session.start", sessionId: "x".repeat(201) }).ok, false);
  assert.equal(validateEvent({ host: "opencode", event: "session.start", sessionId: "C:/private/path" }).ok, false);
  assert.equal(validateEvent({ host: "opencode", event: "session.start", sessionId: "s1", tool: "bad tool name!" }).value.tool, undefined);
  assert.equal(validateEvent({ host: "opencode", event: "session.tool", sessionId: "s1", tool: "C:/private/path" }).value.tool, undefined);

  assert.equal(validateClientMessage({ v: 2, type: "status" }).ok, false);
  assert.equal(validateClientMessage({ v: PROTOCOL_VERSION, type: "status" }).ok, true);
});

test("one core drives presence through an adapter and clears when it leaves", async () => {
  const activities = [];
  await withCore(autoDiscord(activities), async (core, coreEndpoint) => {
    const adapter = new OpencordAdapter({
      host: "opencode",
      clientId: TEST_ID,
      endpoint: coreEndpoint,
      autoCore: false,
    });
    try {
      adapter.start();
      await waitFor(() => adapter.connected);

      adapter.sessionStart("s1", "Auth refactor");
      const idle = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.state === "OpenCode \u00b7 Auth refactor" ? last : null;
      });
      assert.equal(idle.details, "Idle");

      adapter.working("s1");
      const working = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Working" ? last : null;
      });
      assert.equal(working.state, "OpenCode \u00b7 Auth refactor");

      adapter.tool("s1", "read");
      const tool = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Using Reading files" ? last : null;
      });
      assert.equal(tool.state, "OpenCode \u00b7 Auth refactor");

      // A waiting second session outranks the first session's running tool.
      adapter.sessionStart("s2", "Other task");
      adapter.waiting("s2");
      const waiting = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Waiting for input" ? last : null;
      });
      assert.equal(waiting.state, "OpenCode \u00b7 Other task");

      // Ending the selected session must fall back to the other session, not
      // clear presence.
      adapter.sessionEnd("s2");
      const back = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Using Reading files" ? last : null;
      });
      assert.equal(back.state, "OpenCode \u00b7 Auth refactor");

      // A test activity must not survive the adapter that requested it.
      await adapter.test();
      await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Testing Opencord";
      });
    } finally {
      adapter.stop();
    }

    const cleared = await waitFor(() => activities[activities.length - 1] === null);
    assert.equal(cleared, true);
    assert.equal(core.status().adapters, 0);
    assert.equal(core.status().sessions, 0);
  });
});

test("stale, duplicate, and reordered events cannot move a session backwards", async () => {
  const activities = [];
  await withCore(autoDiscord(activities), async (core, coreEndpoint) => {
    const client = await rawClient(coreEndpoint);
    try {
      await client.request(
        { v: PROTOCOL_VERSION, type: "hello", host: "opencode", pid: 1, version: "test" },
        "welcome"
      );
      client.send({
        v: PROTOCOL_VERSION,
        type: "event",
        host: "opencode",
        event: "session.working",
        sessionId: "s1",
        at: 100,
        seq: 10,
      });
      await waitFor(() => core.status().selected && core.status().selected.status === "working");

      // Older event: ignored.
      client.send({
        v: PROTOCOL_VERSION,
        type: "event",
        host: "opencode",
        event: "session.waiting",
        sessionId: "s1",
        at: 90,
        seq: 5,
      });
      // Duplicate seq with a different state: ignored.
      client.send({
        v: PROTOCOL_VERSION,
        type: "event",
        host: "opencode",
        event: "session.idle",
        sessionId: "s1",
        at: 100,
        seq: 10,
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(core.status().selected.status, "working");
    } finally {
      client.socket.destroy();
    }
  });
});

test("a second core refuses ownership and leaves the first serving", async () => {
  const activities = [];
  await withCore(autoDiscord(activities), async (core, coreEndpoint) => {
    const second = new OpencordCore({ endpoint: coreEndpoint, clientId: TEST_ID });
    await second.start();
    assert.equal(second.duplicate, true);
    assert.ok(second.existingStatus, "expected the first core's status");
    assert.equal(second.existingStatus.stages.handshake, "ready");
    await second.stop();

    const stillThere = await probeCore(coreEndpoint);
    assert.ok(stillThere, "first core should still answer");
    assert.equal(stillThere.pid, process.pid);
  });
});

test("pause clears presence and resume restores the selected session", async () => {
  const activities = [];
  await withCore(autoDiscord(activities), async (core, coreEndpoint) => {
    const adapter = new OpencordAdapter({
      host: "opencode",
      clientId: TEST_ID,
      endpoint: coreEndpoint,
      autoCore: false,
    });
    try {
      adapter.start();
      await waitFor(() => adapter.connected);
      adapter.sessionStart("s1", "Pause test");
      adapter.working("s1");
      await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Working";
      });

      await adapter.pause();
      await waitFor(() => activities[activities.length - 1] === null);
      assert.equal(core.status().paused, true);

      await adapter.resumeCore();
      const restored = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Working" ? last : null;
      });
      assert.equal(restored.state, "OpenCode \u00b7 Pause test");
      assert.equal(core.status().paused, false);
    } finally {
      adapter.stop();
    }
  });
});

test("a rejected host image falls back to text-only presence", async () => {
  const activities = [];
  const options = { rejectAssetOnce: true };
  await withCore(autoDiscord(activities, options), async (core, coreEndpoint) => {
    const adapter = new OpencordAdapter({
      host: "opencode",
      clientId: TEST_ID,
      endpoint: coreEndpoint,
      autoCore: false,
    });
    try {
      adapter.start();
      await waitFor(() => adapter.connected);
      adapter.sessionStart("s1", "Asset test");
      adapter.working("s1");

      await waitFor(() => core.status().hostImages.host_opencode === "disabled");
      const textOnly = await waitFor(() => {
        const last = activities[activities.length - 1];
        return last && last.details === "Working" && !last.assets ? last : null;
      });
      assert.equal(textOnly.assets, undefined);
      assert.equal(core.status().stages.activity, "acked");
    } finally {
      adapter.stop();
    }
  });
});

test("installer is idempotent, pins the version, and removes only its own file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencord-install-"));
  const previous = process.env.OPENCORD_OPENCODE_CONFIG;
  const previousHome = process.env.OPENCORD_HOME;
  process.env.OPENCORD_HOME = dir;
  process.env.OPENCORD_OPENCODE_CONFIG = dir;
  try {
    const first = installPlugin();
    const target = path.join(dir, "plugins", "opencord.js");
    assert.equal(first.filter((row) => row.host === "OpenCode")[0].status, "installed");
    assert.ok(fs.existsSync(target));

    const content = fs.readFileSync(target, "utf8");
    assert.ok(content.indexOf("// opencord — Discord Rich Presence for AI coding platforms") === 0);
    assert.ok(content.includes('var PLUGIN_VERSION = "' + PLUGIN_VERSION + '";'));

    const second = installPlugin();
    assert.equal(second.filter((row) => row.host === "OpenCode")[0].status, "unchanged");

    const forced = installPlugin({ force: true });
    assert.equal(forced.filter((row) => row.host === "OpenCode")[0].status, "updated");

    const removed = uninstallPlugin();
    assert.equal(removed.filter((row) => row.host === "OpenCode")[0].status, "removed");
    assert.equal(fs.existsSync(target), false);
  } finally {
    if (previous === undefined) delete process.env.OPENCORD_OPENCODE_CONFIG;
    else process.env.OPENCORD_OPENCODE_CONFIG = previous;
    if (previousHome === undefined) delete process.env.OPENCORD_HOME;
    else process.env.OPENCORD_HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode-only install leaves other host configs untouched", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opencord-opencode-only-"));
  const opencodeConfig = path.join(home, "opencode-config");
  const claudeDir = path.join(home, ".claude");
  const previousConfig = process.env.OPENCORD_OPENCODE_CONFIG;
  const previousHome = process.env.OPENCORD_HOME;
  process.env.OPENCORD_HOME = home;
  process.env.OPENCORD_OPENCODE_CONFIG = opencodeConfig;
  fs.mkdirSync(opencodeConfig, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ custom: true }));
  try {
    const installed = installPlugin({ skipHooks: true });
    const target = path.join(opencodeConfig, "plugins", "opencord.js");
    assert.equal(installed.length, 1);
    assert.equal(installed[0].host, "OpenCode");
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(path.join(home, ".opencord", "opencord.js")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claudeDir, "settings.json"), "utf8")), { custom: true });

    const removed = uninstallPlugin({ skipHooks: true });
    assert.equal(removed.length, 1);
    assert.equal(removed[0].status, "removed");
    assert.equal(fs.existsSync(target), false);
  } finally {
    if (previousConfig === undefined) delete process.env.OPENCORD_OPENCODE_CONFIG;
    else process.env.OPENCORD_OPENCODE_CONFIG = previousConfig;
    if (previousHome === undefined) delete process.env.OPENCORD_HOME;
    else process.env.OPENCORD_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the first adapter promotes to core and later adapters join it", async () => {
  const activities = [];
  const discordPipe = makeEndpoint("discord");
  const endpoint = makeEndpoint("core");
  const previousIpc = process.env.OPENCORD_IPC_PATH;
  process.env.OPENCORD_IPC_PATH = discordPipe;
  const server = await startFakeDiscord(discordPipe, autoDiscord(activities));
  const first = new OpencordAdapter({ host: "opencode", clientId: TEST_ID, endpoint: endpoint });
  const second = new OpencordAdapter({ host: "claude", clientId: TEST_ID, endpoint: endpoint });
  try {
    first.start();
    second.start();
    await waitFor(() => first.connected && second.connected);
    await waitFor(() => first.core || second.core);

    const owners = (first.core ? 1 : 0) + (second.core ? 1 : 0);
    assert.equal(owners, 1, "exactly one adapter should own the core");
    const core = first.core || second.core;

    first.sessionStart("s1", "One");
    first.working("s1");
    second.sessionStart("s2", "Two");
    second.waiting("s2");

    await waitFor(() => {
      const status = core.status();
      return status.sessions === 2 && status.selected && status.selected.sessionId === "s2";
    });
    assert.equal(core.status().selected.host, "claude");

    // Stopping the non-owner must not clear the selected session.
    second.stop();
    await waitFor(() => core.status().sessions === 1);
    assert.equal(core.status().selected.sessionId, "s1");
    await waitFor(() => {
      const last = activities[activities.length - 1];
      return last && last.state === "OpenCode · One";
    });

    // Stopping the owner shuts its core down and frees the endpoint, so a
    // host plugin reload cannot leave an orphaned core serving stale code.
    const owner = first.core ? first : second;
    const ownedCore = owner.core;
    owner.stop();
    await ownedCore.stop();
    let remaining = await probeCore(endpoint);
    for (let i = 0; i < 50 && remaining; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      remaining = await probeCore(endpoint);
    }
    assert.equal(remaining, null, "endpoint should be released after the owner stops");
  } finally {
    first.stop();
    second.stop();
    if (previousIpc === undefined) delete process.env.OPENCORD_IPC_PATH;
    else process.env.OPENCORD_IPC_PATH = previousIpc;
    await closeServer(server);
  }
});

test("host hook normalizers forward only lifecycle, session id, and tool label", () => {
  const canary = "PRIVATE_PROMPT_PATH_SECRET";
  const normalized = normalizeHookEvent("claude", {
    hook_event_name: "PreToolUse",
    session_id: "session-1",
    tool_name: "Bash",
    prompt: canary,
    cwd: "C:/private/path",
    transcript_path: "C:/private/transcript.jsonl",
    tool_input: { command: canary, file_path: canary },
  });
  assert.deepEqual(normalized, {
    host: "claude",
    kind: "session.tool",
    sessionId: "session-1",
    tool: "Bash",
  });
  assert.equal(JSON.stringify(normalized).includes(canary), false);
  assert.equal(normalizeHookEvent("claude", {
    hook_event_name: "Notification",
    notification_type: "idle_prompt",
    session_id: "s1",
  }), null);
  assert.deepEqual(normalizeHookEvent("claude", {
    hook_event_name: "Notification",
    notification_type: "permission_prompt",
    session_id: "s1",
    message: canary,
  }), { host: "claude", kind: "session.waiting", sessionId: "s1" });
  assert.deepEqual(normalizeHookEvent("gemini", {
    hookEventName: "BeforeTool",
    sessionId: "g1",
    toolCall: { name: "write_file", args: { Content: canary } },
    lastUserInput: canary,
  }), { host: "gemini", kind: "session.tool", sessionId: "g1", tool: "write_file" });
  assert.equal(normalizeHookEvent("antigravity", {
    hookEventName: "SessionEnd",
    conversationId: "a1",
  }), null, "Antigravity does not document SessionEnd");
});

test("hook client acknowledges events and preserves sessions between invocations", async () => {
  const activities = [];
  await withCore(autoDiscord(activities), async (core, endpoint) => {
    const previousEndpoint = process.env.OPENCORD_CORE_ENDPOINT;
    process.env.OPENCORD_CORE_ENDPOINT = endpoint;
    try {
      const accepted = await sendHookEvent({ host: "claude", kind: "session.start", sessionId: "hook-session" });
      assert.equal(accepted, true, "hook client receives core acceptance, not a Discord visibility claim");
      await waitFor(() => core.status().sessions === 1 && core.status().adapters === 0);
      const retained = activities[activities.length - 1];
      assert.ok(retained && retained.state === "Claude Code", "presence remains active after the hook process exits");

      const ended = await sendHookEvent({ host: "claude", kind: "session.end", sessionId: "hook-session" });
      assert.equal(ended, true);
      await waitFor(() => core.status().sessions === 0);
      await waitFor(() => activities[activities.length - 1] === null);
    } finally {
      if (previousEndpoint === undefined) delete process.env.OPENCORD_CORE_ENDPOINT;
      else process.env.OPENCORD_CORE_ENDPOINT = previousEndpoint;
    }
  });
});

test("hook installer merges and removes only Opencord-owned entries", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opencord-hooks-"));
  const oldHome = process.env.OPENCORD_HOME;
  const oldCodex = process.env.CODEX_HOME;
  process.env.OPENCORD_HOME = home;
  process.env.CODEX_HOME = path.join(home, ".codex");
  try {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(home, ".antigravity"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ custom: "keep" }));
    fs.writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({
      general: { vimMode: true },
      hooks: { BeforeTool: [{ matcher: "other", hooks: [{ name: "other", type: "command", command: "keep-me" }] }] },
    }));
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "config", "hooks.json"), JSON.stringify({ custom: { enabled: true } }));

    fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "[features]\nhooks = false\n");
    const policyRows = installHookAdapters("install");
    assert.match(policyRows.find((row) => row.host === "Codex").status, /blocked by policy/);
    assert.equal(fs.existsSync(path.join(process.env.CODEX_HOME, "hooks.json")), false);
    fs.unlinkSync(path.join(process.env.CODEX_HOME, "config.toml"));

    const installed = installHookAdapters("install");
    assert.equal(installed.length, 4);
    assert.ok(fs.existsSync(path.join(process.env.CODEX_HOME, "hooks.json")));
    const repeated = installHookAdapters("install");
    assert.ok(repeated.every((row) => row.status.startsWith("unchanged")), "repeat install is semantically idempotent");
    const gemini = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"));
    assert.equal(gemini.general.vimMode, true);
    assert.equal(gemini.hooks.BeforeTool.length, 2);
    const antigravity = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.equal(antigravity.custom.enabled, true);
    assert.equal(antigravity.opencord.enabled, true);

    const removed = installHookAdapters("remove");
    assert.equal(removed.length, 4);
    const geminiAfter = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"));
    assert.deepEqual(geminiAfter.hooks.BeforeTool, [{ matcher: "other", hooks: [{ name: "other", type: "command", command: "keep-me" }] }]);
    const antigravityAfter = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.deepEqual(antigravityAfter, { custom: { enabled: true } });
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(claudeAfter, { custom: "keep" });
  } finally {
    if (oldHome === undefined) delete process.env.OPENCORD_HOME;
    else process.env.OPENCORD_HOME = oldHome;
    if (oldCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodex;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
