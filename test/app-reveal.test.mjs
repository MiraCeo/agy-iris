import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { executeAppTool } from "../src/app-router.mjs";
import { IrisVault } from "../src/vault.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris reveal, "));
  const old = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_VAULT = path.join(dir, "archive");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "a.png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 3, height: 3 })));
  const { blobPath, sha256 } = new IrisVault().ingestFile(file);
  const child = Object.assign(new EventEmitter(), { unref: t.mock.fn(), kill: t.mock.fn() });
  const spawn = t.mock.method(childProcess, "spawn", () => child);
  return { child, blobPath, sha256, spawn, reveal: () => executeAppTool("iris_app_reveal", { sha256 }) };
}

// Compare the actual callbacks: a listener count of one could still mean the
// original error handler retains the entire settled request.
function trackRequest(child) {
  const [onError] = child.listeners("error");
  assert.equal(typeof onError, "function");
  assert.equal(child.listenerCount("spawn"), 1);
  assert.equal(child.listenerCount("exit"), 1);
  return () => {
    assert.equal(child.listenerCount("spawn"), 0);
    assert.equal(child.listenerCount("exit"), 0);
    assert.equal(child.listenerCount("error"), 1);
    assert.notEqual(child.listeners("error")[0], onError);
  };
}

for (const [code, signal, ok] of [[0, null, true], [1, null, true], [2, null, false],
  [null, "SIGTERM", false], [0, "SIGKILL", false]]) {
  test("reveal: early Explorer exit " + code + "/" + signal, async t => {
    const { child, spawn, blobPath, sha256, reveal } = fixture(t);
    const answer = reveal();
    const assertDetached = trackRequest(child);
    assert.deepEqual(spawn.mock.calls[0].arguments,
      ["explorer.exe", ["/select," + blobPath], { shell: false, stdio: "ignore" }]);
    child.emit("spawn");
    child.emit("exit", code, signal);
    assertDetached();
    child.emit("error", new Error("late error"));
    const result = await answer;
    if (ok) assert.deepEqual(result.structuredContent.data, { sha256, revealed: true });
    else assert.equal(result.structuredContent.error.code, "REVEAL_FAILED");
    assert.equal(child.unref.mock.callCount(), 0);
    assert.equal(child.kill.mock.callCount(), 0);
  });
}

test("reveal: spawn failure and synchronous spawn exceptions settle once; hard links never launch", async t => {
  const { child, spawn, blobPath, reveal } = fixture(t);
  const answer = reveal();
  const assertDetached = trackRequest(child);
  child.emit("error", new Error("not installed"));
  assertDetached();
  child.emit("exit", 0, null);
  assert.equal((await answer).structuredContent.error.code, "REVEAL_FAILED");
  spawn.mock.mockImplementation(() => { throw new Error("failed to start"); });
  assert.equal((await reveal()).structuredContent.error.code, "REVEAL_FAILED");
  fs.linkSync(blobPath, blobPath + ".alias");
  assert.equal((await reveal()).structuredContent.error.code, "REVEAL_FAILED");
  assert.equal(spawn.mock.callCount(), 2);
});

test("P2-04: resident Explorer drops request listeners and retains only a shared late-error guard", async t => {
  const { child, spawn, sha256, reveal } = fixture(t);
  const answer = reveal();
  const assertDetached = trackRequest(child);
  const start = performance.now();
  child.emit("spawn");
  assert.deepEqual((await answer).structuredContent.data, { sha256, revealed: true });
  assert.ok(performance.now() - start >= 330);
  assertDetached();
  child.emit("error", new Error("late resident error"));
  child.emit("exit", 2, null);
  child.emit("error", new Error("after exit"));
  assert.equal(child.unref.mock.callCount(), 1);
  assert.equal(child.kill.mock.callCount(), 0);

  const other = new EventEmitter();
  spawn.mock.mockImplementation(() => other);
  const failed = reveal();
  const assertOtherDetached = trackRequest(other);
  other.emit("spawn");
  other.emit("error", new Error("during observation"));
  assert.equal((await failed).structuredContent.error.code, "REVEAL_FAILED");
  assertOtherDetached();
  assert.equal(child.listeners("error")[0], other.listeners("error")[0]);
});
