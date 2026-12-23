import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { MAX_INLINE_BYTES } from "../src/mcp-server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "src", "mcp-entry.mjs");

function startMcp(vaultDir) {
  const child = spawn(process.execPath, [ENTRY_PATH], {
    env: { ...process.env, AGY_IRIS_VAULT: vaultDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let batchWaiter = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (Array.isArray(msg)) {
      if (batchWaiter) {
        const fn = batchWaiter;
        batchWaiter = null;
        fn(msg);
      }
      return;
    }
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });

  let nextId = 1;
  function sendRaw(payload, expectId = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timeout waiting for MCP response")), 8000);
      if (Array.isArray(payload)) {
        batchWaiter = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
      } else {
        pending.set(expectId, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      }
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function send(method, params) {
    const id = nextId++;
    return sendRaw({ jsonrpc: "2.0", id, method, params }, id);
  }

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return {
    send,
    sendRaw,
    notify,
    close: () => {
      rl.close();
      child.stdin.end();
      child.kill();
    },
  };
}

test("Stdio MCP enforces version whitelist, batch arrays, JSON-RPC error codes, and bounded valid Chinese JSON (P0-03, P0-04, P1-21)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-"));
  const vaultDir = path.join(tmp, "vault");
  const imgPath = path.join(tmp, "board.png");
  const png = new PNG({ width: 300, height: 200 });
  png.data.fill(180);
  fs.writeFileSync(imgPath, PNG.sync.write(png));

  const client = startMcp(vaultDir);
  try {
    // Unknown protocol version must NOT be echoed back verbatim
    const initUnknown = await client.send("initialize", {
      protocolVersion: "2099-01-01",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    });
    assert.equal(initUnknown.result.protocolVersion, "2025-03-26");

    // Supported version accepted + notifications/initialized produces no response
    const init = await client.send("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    client.notify("notifications/initialized", {});

    // JSON-RPC batch array returns array of responses (P0-04)
    const batch = await client.sendRaw([
      { jsonrpc: "2.0", id: "b1", method: "ping" },
      { jsonrpc: "2.0", id: "b2", method: "ping" },
    ]);
    assert.equal(Array.isArray(batch), true);
    assert.equal(batch.length, 2);
    assert.deepEqual(batch.map((r) => r.id), ["b1", "b2"]);

    // Strict JSON-RPC error codes (P1-21)
    const badVer = await client.sendRaw({ jsonrpc: "1.0", id: 9001, method: "ping" }, 9001);
    assert.equal(badVer.error.code, -32600);

    const emptyObj = await client.sendRaw({}, null);
    assert.equal(emptyObj.error.code, -32600);

    const nullId = await client.sendRaw({ jsonrpc: "2.0", id: null, method: "ping" }, null);
    assert.equal(nullId.error.code, -32600);

    const unknownTool = await client.send("tools/call", { name: "iris_nonexistent", arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    const badParams = await client.send("tools/call", { name: "iris_inspect", arguments: { paths: [] } });
    assert.equal(badParams.error.code, -32602);

    // Reject userTitle mutation via MCP (P1-10)
    const inspectResp = await client.send("tools/call", {
      name: "iris_inspect",
      arguments: { paths: [imgPath], client: "agy", conversationId: "conv-1", project: "p1" },
    });
    const sha = JSON.parse(inspectResp.result.content[0].text).items[0].sha256;

    const forbidUserTitle = await client.send("tools/call", {
      name: "iris_note",
      arguments: { ref: sha, userTitle: "nope", aiTitle: "ok" },
    });
    assert.equal(forbidUserTitle.error.code, -32602);

    // Append >10KB Chinese note and verify read returns <=8000B VALID JSON with zero U+FFFD (P0-03)
    const longZh = "季度核心指标分层与核验规则逐字核实文本。".repeat(350);
    const appendResp = await client.send("tools/call", {
      name: "iris_note",
      arguments: {
        ref: sha,
        level: "verified-1:1",
        full: true,
        aiTitle: "超长中文笔记测试",
        content: longZh,
      },
    });
    assert.equal(appendResp.result.isError, false);

    const readResp = await client.send("tools/call", {
      name: "iris_note",
      arguments: { ref: sha, action: "read" },
    });
    const rawText = readResp.result.content[0].text;
    assert.ok(Buffer.byteLength(rawText, "utf8") <= MAX_INLINE_BYTES);
    assert.equal(rawText.includes("\uFFFD"), false);
    const parsedNote = JSON.parse(rawText);
    assert.equal(parsedNote.truncated, true);
    assert.ok(parsedNote.fullPath);

    // 20-item inspect batch must also stay <=8000B valid JSON
    const batch20 = await client.send("tools/call", {
      name: "iris_inspect",
      arguments: { paths: Array.from({ length: 20 }, () => sha) },
    });
    const text20 = batch20.result.content[0].text;
    assert.ok(Buffer.byteLength(text20, "utf8") <= MAX_INLINE_BYTES);
    const parsed20 = JSON.parse(text20);
    assert.equal(parsed20.truncated, true);
    assert.ok(parsed20.omittedCount > 0);
  } finally {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
