const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { io: connect } = require("socket.io-client");
const { HOST, startBridge } = require("../cli/bridge-transport");
const { isPrivateName, resolveProjectFile } = require("../cli/bridge-files");

test("bridge opens an authenticated connection for the browser it paired", async () => {
  const origin = "http://localhost:3000";
  const { io, http, pairingUrl } = startBridge(origin);
  await new Promise((resolve, reject) =>
    http.once("error", reject).listen(0, HOST, resolve),
  );
  assert.equal(http.address().address, HOST);
  const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("nexideBridge");
  assert.match(token, /^[a-f0-9]{64}$/);
  const socket = connect(`http://${HOST}:${http.address().port}`, {
    transports: ["websocket"],
    extraHeaders: { Origin: origin },
    auth: { token },
    reconnection: false,
    timeout: 1500,
  });

  try {
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    assert.equal(socket.connected, true);
  } finally {
    socket.disconnect();
    await new Promise((resolve) => io.close(resolve));
  }
});

test("local bridge file policy allows examples and ordinary project files", (t) => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexide-bridge-"));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workdir, "readme.md"), "# Sample");
  assert.equal(resolveProjectFile(workdir, "readme.md"), path.join(fs.realpathSync(workdir), "readme.md"));
  assert.equal(isPrivateName(".env.example"), false);
  assert.equal(isPrivateName(".env.local"), true);
  assert.equal(isPrivateName(".npmrc"), true);
  assert.equal(isPrivateName("local-key.pem"), true);
});
