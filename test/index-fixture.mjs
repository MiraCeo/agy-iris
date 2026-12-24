import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_INLINE_BYTES, executeTool } from "../src/mcp-server.mjs";
import { IndexQueries } from "../src/index-query.mjs";
import { IrisVault } from "../src/vault.mjs";

export const seen = "2026-12-23T06:07:08.000Z";
export const ref = n => String(n).padStart(12, "0");

// Real v1 index, no blobs or notes: metadata queries must not depend on either.
export function fixture(t, rows, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-index-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(dir, "vault"));
  const queries = new IndexQueries(options);
  const items = {};
  for (const [i, row] of rows.entries()) {
    const sha256 = row.sha256 ?? ref(i + 1).padEnd(64, "a");
    items[sha256] = {
      sha256, format: "png", ext: "png", mimeType: "image/png", width: 32, height: 16, bytes: 256,
      blobRelPath: vault.blobRelPath(sha256, "png"), noteRelPath: vault.noteRelPath(sha256),
      firstSeenAt: seen, lastSeenAt: seen, seenCount: 1, fileMtime: null, noteStatus: "none",
      clients: ["agy"], projects: [], tags: [], originalNames: [], userTitle: "", aiTitle: "", summary: "",
      ...row,
    };
  }
  if (rows.length) vault.saveIndex({ items });
  const call = (args = {}) => {
    const { text } = executeTool("iris_index", args.cursor ? args : { vaultDir: vault.root, ...args }, null, queries);
    const bytes = Buffer.byteLength(text);
    assert.ok(bytes <= MAX_INLINE_BYTES, `iris_index returned ${bytes} B`);
    assert.ok(!text.includes("\uFFFD"));
    return { bytes, page: JSON.parse(text) };
  };
  return { dir, vault, items, queries, call, query: args => call(args).page };
}
