"use strict";

// Engineering-validation tests for the Opencord IPC client.
// They run against a fake Discord pipe, never the real Discord client.

const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const plugin = require("../opencord.js");
const {
  OpencordRPC,
  buildActivity,
  allowlistActivity,
  candidatePipes,
  resolveClientId,
  isApplicationId,
  HOST,
  hostState,
  BUILD_CLIENT_ID,
} = plugin.__test;

function makePipePath() {
  const id = process.pid + "-" + crypto.randomBytes(4).toString("hex");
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

function waitForReady(rpc) {
  return new Promise((resolve) => { rpc.onReady = resolve; });
}

async function withFakeDiscord(onFrame, fn) {
  const pipe = makePipePath();
  process.env.OPENCORD_IPC_PATH = pipe;
  const server = await startFakeDiscord(pipe, onFrame);
  const rpc = new OpencordRPC("123456789012345678");
  try {
    return await fn(rpc, server);
  } finally {
    rpc.destroyed = true;
    rpc.teardown();
    delete process.env.OPENCORD_IPC_PATH;
    await closeServer(server);
  }
}

function readyFrame() {
  return { cmd: "DISPATCH", evt: "READY", nonce: null, data: { v: 1 } };
}

test("handshake carries client_id and SET_ACTIVITY is nonce-acked", async () => {
  let handshake = null;
  let activity = null;

  await withFakeDiscord(({ op, payload, send }) => {
    if (op === 0) {
      handshake = payload;
      send(1, readyFrame());
      return;
    }
    if (op === 1 && payload.cmd === "SET_ACTIVITY") {
      activity = payload;
      send(1, { cmd: "SET_ACTIVITY", evt: null, nonce: payload.nonce, data: payload.args.activity });
    }
  }, async (rpc) => {
    const ready = waitForReady(rpc);
    rpc.connect();
    await ready;

    const ack = await rpc.setActivity(buildActivity({ details: "Working", state: "Demo", start: 123 }));

    assert.equal(handshake.client_id, "123456789012345678");
    assert.equal(handshake.v, 1);
    assert.equal(activity.cmd, "SET_ACTIVITY");
    assert.equal(activity.args.activity.details, "Working");
    assert.equal(activity.args.activity.state, "Demo");
    assert.equal(ack.nonce, activity.nonce);
    assert.equal(rpc.stages.handshake, "ready");
    assert.equal(rpc.stages.activity, "acked");
  });
});

test("parses a READY frame split across chunks", async () => {
  await withFakeDiscord(({ op, sock }) => {
    if (op !== 0) return;
    const ready = frame(1, readyFrame());
    sock.write(ready.slice(0, 5));
    setTimeout(() => sock.write(ready.slice(5)), 40);
  }, async (rpc) => {
    const ready = waitForReady(rpc);
    rpc.connect();
    await ready;
    assert.equal(rpc.stages.handshake, "ready");
  });
});

test("surfaces a rejected SET_ACTIVITY with the Discord error", async () => {
  await withFakeDiscord(({ op, payload, send }) => {
    if (op === 0) {
      send(1, readyFrame());
      return;
    }
    if (op === 1 && payload.cmd === "SET_ACTIVITY") {
      send(1, {
        cmd: "SET_ACTIVITY",
        evt: "ERROR",
        nonce: payload.nonce,
        data: { code: 4000, message: "Invalid activity" },
      });
    }
  }, async (rpc) => {
    const ready = waitForReady(rpc);
    rpc.connect();
    await ready;

    await assert.rejects(
      () => rpc.setActivity(buildActivity({ details: "Bad", state: "Update" })),
      /Invalid activity/
    );
    assert.equal(rpc.stages.activity, "rejected");
    assert.match(rpc.lastReject.message, /Invalid activity/);
  });
});

test("clear sends SET_ACTIVITY with no activity payload", async () => {
  let cleared = null;
  await withFakeDiscord(({ op, payload, send }) => {
    if (op === 0) {
      send(1, readyFrame());
      return;
    }
    if (op === 1 && payload.cmd === "SET_ACTIVITY") {
      if (!payload.args.activity) cleared = payload;
      send(1, { cmd: "SET_ACTIVITY", evt: null, nonce: payload.nonce, data: {} });
    }
  }, async (rpc) => {
    const ready = waitForReady(rpc);
    rpc.connect();
    await ready;

    await rpc.clearActivity();
    assert.ok(cleared, "expected a clear frame");
    assert.equal(cleared.args.activity, undefined);
    assert.ok(cleared.args.pid, "expected a pid");
  });
});

test("activity allowlist drops unknown and sensitive fields", () => {
  const input = {
    details: "Working",
    state: "Demo",
    timestamps: { start: 5 },
    assets: { large_image: "x", large_text: "t", secret_asset: "no" },
    prompts: "secret prompt",
    filePath: "C:/users/me/secret.js",
    token: "abc",
  };
  const out = allowlistActivity(input);

  assert.deepEqual(out, {
    details: "Working",
    state: "Demo",
    timestamps: { start: 5 },
    assets: { large_image: "x", large_text: "t" },
  });
  assert.equal(JSON.stringify(out).includes("secret"), false);
  assert.equal(JSON.stringify(out).includes("C:/"), false);
});

test("buildActivity emits only details, state, timestamps", () => {
  const built = buildActivity({ details: "Working", state: "Demo", start: 5, prompts: "nope", path: "nope" });
  assert.deepEqual(Object.keys(built).sort(), ["details", "state", "timestamps"]);
});

test("host branding puts the host in the state line and sends its image", () => {
  assert.deepEqual(HOST, { id: "opencode", label: "OpenCode", asset: "host_opencode" });
  assert.equal(hostState(), "OpenCode");
  assert.equal(hostState("OpenCode"), "OpenCode");
  assert.equal(hostState("auth refactor"), "OpenCode · auth refactor");

  const activity = allowlistActivity(buildActivity({
    details: "Working",
    state: hostState("auth refactor"),
    start: 5,
    assets: { large_image: HOST.asset, large_text: HOST.label, secret_asset: "no" },
  }));

  assert.deepEqual(activity, {
    details: "Working",
    state: "OpenCode · auth refactor",
    timestamps: { start: 5 },
    assets: { large_image: "host_opencode", large_text: "OpenCode" },
  });
});

test("OPENCORD_IPC_PATH overrides endpoint discovery", () => {
  process.env.OPENCORD_IPC_PATH = "custom-endpoint";
  try {
    assert.deepEqual(candidatePipes(), ["custom-endpoint"]);
  } finally {
    delete process.env.OPENCORD_IPC_PATH;
  }
});

test("source builds ship a placeholder, never an Application ID", () => {
  assert.equal(BUILD_CLIENT_ID, "__OPENCORD_BUILD_APP_ID__");
  assert.equal(isApplicationId(BUILD_CLIENT_ID), false);
  assert.equal(isApplicationId("123456789012345678"), true);
  assert.equal(isApplicationId("not-an-id"), false);
  assert.equal(isApplicationId("123"), false);
});

test("identity precedence: environment > build > stored", () => {
  const saved = process.env.OPENCORD_CLIENT_ID;
  try {
    delete process.env.OPENCORD_CLIENT_ID;
    assert.deepEqual(
      resolveClientId({ buildId: "222222222222222222", storedId: "333333333333333333" }),
      { id: "222222222222222222", source: "build-injected" }
    );
    assert.deepEqual(
      resolveClientId({ buildId: BUILD_CLIENT_ID, storedId: "333333333333333333" }),
      { id: "333333333333333333", source: "local override" }
    );

    process.env.OPENCORD_CLIENT_ID = "111111111111111111";
    assert.deepEqual(
      resolveClientId({ buildId: "222222222222222222", storedId: "333333333333333333" }),
      { id: "111111111111111111", source: "environment override" }
    );
  } finally {
    if (saved === undefined) delete process.env.OPENCORD_CLIENT_ID;
    else process.env.OPENCORD_CLIENT_ID = saved;
  }
});

test("release build injects the project identity and removes the placeholder", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "opencord-build-"));
  try {
    execFileSync(process.execPath, ["scripts/build.js"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, OPENCORD_APP_ID: "123456789012345678", OPENCORD_BUILD_OUT: out },
      stdio: "pipe",
    });
    const built = fs.readFileSync(path.join(out, "opencord.js"), "utf8");
    assert.match(built, /var BUILD_CLIENT_ID = "123456789012345678";/);
    assert.equal(built.includes("__OPENCORD_BUILD_APP_ID__"), false);
    assert.ok(fs.existsSync(path.join(out, "VERSION")));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("release build refuses a missing or invalid identity", () => {
  for (const value of ["", "not-an-id", "123"]) {
    assert.throws(() => {
      execFileSync(process.execPath, ["scripts/build.js"], {
        cwd: path.join(__dirname, ".."),
        env: { ...process.env, OPENCORD_APP_ID: value, OPENCORD_BUILD_OUT: path.join(os.tmpdir(), "opencord-build-invalid") },
        stdio: "pipe",
      });
    });
  }
});
