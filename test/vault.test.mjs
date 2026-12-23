import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { IrisVault } from "../src/vault.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-vault-"));
}

function writeTestPng(filePath, w, h, seed = 42) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = seed & 0xff;
    png.data[i + 1] = (seed + 50) & 0xff;
    png.data[i + 2] = (seed + 100) & 0xff;
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

test("vault ingests, detects equal-length blob tamper on re-ingest, and verifies full mirror integrity", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const src1 = path.join(tmp, "a.png");
    const src2 = path.join(tmp, "b-copy.png");
    writeTestPng(src1, 64, 48, 17);
    fs.copyFileSync(src1, src2);

    const r1 = vault.ingestFile(src1, {
      client: "agy",
      via: "local-path",
      conversationId: "conv-111",
      project: "alpha",
      tags: ["ui"],
      userTitle: "My Custom Title",
      allowOverwriteUserTitle: true,
    });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.userTitle, "My Custom Title");

    const r2 = vault.ingestFile(src2, {
      client: "cli",
      via: "import",
      conversationId: "conv-222",
      project: "beta",
      tags: ["copy"],
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.seenCount, 2);
    assert.deepEqual(r2.clients, ["agy", "cli"]);

    // Verify catches index/note title drift (mirror consistency)
    const idxObj = JSON.parse(fs.readFileSync(vault.indexPath, "utf8"));
    idxObj.items[r1.sha256].userTitle = "Drifted";
    fs.writeFileSync(vault.indexPath, JSON.stringify(idxObj, null, 2));
    const vDrift = vault.verify();
    assert.equal(vDrift.ok, false);
    assert.match(vDrift.errors.join("\n"), /Title\/summary drift/);

    // Repair via rebuildIndex() without losing authoritative note metadata
    const rebuilt = vault.rebuildIndex();
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.rebuiltItems, 1);
    assert.equal(vault.verify().ok, true);
    assert.equal(vault.loadIndex().items[r1.sha256].userTitle, "My Custom Title");

    // Equal-length blob tamper MUST be caught on re-ingest (not blindly deduplicated)
    const blobBytes = fs.readFileSync(r1.blobPath);
    blobBytes[blobBytes.length - 1] ^= 0xff;
    fs.writeFileSync(r1.blobPath, blobBytes);
    assert.throws(() => vault.ingestFile(src1, { client: "agy" }), /Immutable blob corruption/);
    assert.equal(vault.verify().ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing index.json does NOT wipe notes metadata and rebuildIndex recovers cleanly (P0-02)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const img = path.join(tmp, "orig.png");
    writeTestPng(img, 100, 80, 55);

    const r = vault.ingestFile(img, {
      client: "agy",
      userTitle: "Human Title",
      allowOverwriteUserTitle: true,
    });
    vault.appendNote(r.sha256, {
      level: "verified-1:1",
      region: "full",
      aiTitle: "AI Semantic Title",
      summary: "Important summary",
      tags: ["gold"],
      content: "Verbatim text",
    });

    // Simulate index.json deletion
    fs.unlinkSync(vault.indexPath);

    // Re-ingesting while index.json is missing must REFUSE to treat vault as empty
    assert.throws(() => vault.ingestFile(img, { client: "agy" }), /index\.json is missing/);

    // rebuildIndex restores all authoritative note fields
    const rec = vault.rebuildIndex();
    assert.equal(rec.ok, true);
    assert.equal(rec.rebuiltItems, 1);
    const idx = vault.loadIndex().items[r.sha256];
    assert.equal(idx.userTitle, "Human Title");
    assert.equal(idx.aiTitle, "AI Semantic Title");
    assert.equal(idx.summary, "Important summary");
    assert.deepEqual(idx.tags, ["gold"]);
    assert.equal(idx.noteStatus, "verified-1:1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing note for indexed SHA errors on readNote and re-ingest (P1-08); array items rejected (P1-07)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const img = path.join(tmp, "x.png");
    writeTestPng(img, 50, 50, 12);
    const r = vault.ingestFile(img);

    fs.unlinkSync(r.notePath);
    assert.throws(() => vault.readNote(r.sha256), /Missing authoritative note document/);
    assert.throws(() => vault.ingestFile(img), /Note file missing on disk/);

    // Corrupt index.json with items: []
    fs.writeFileSync(vault.indexPath, JSON.stringify({ schemaVersion: 1, updatedAt: "", items: [] }));
    assert.throws(() => vault.loadIndex(), /expected object items map/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("appendNote validates bounds/userTitle BEFORE mutating vault (P1-09, P1-10, P1-11)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const big = path.join(tmp, "big.png");
    writeTestPng(big, 2500, 100, 88);

    // Failed verified-1:1 append via file path must NOT auto-ingest the file
    assert.throws(
      () => vault.appendNote(big, { level: "verified-1:1", content: "no region" }),
      /require an explicit pixel region/,
    );
    assert.equal(fs.existsSync(vault.indexPath), false);

    // Out-of-bounds region rejected BEFORE ingesting
    assert.throws(
      () =>
        vault.appendNote(big, {
          level: "verified-1:1",
          region: { x: 2400, y: 0, w: 200, h: 50 },
          content: "oob",
        }),
      /Invalid or out-of-bounds region/,
    );
    assert.equal(fs.existsSync(vault.indexPath), false);

    // Negative coordinate rejected
    assert.throws(
      () =>
        vault.appendNote(big, {
          level: "verified-1:1",
          region: { x: -1, y: 0, w: 10, h: 10 },
          content: "neg",
        }),
      /Invalid or out-of-bounds region/,
    );

    // Programmatic userTitle protection
    const ing = vault.ingestFile(big, { userTitle: "Locked", allowOverwriteUserTitle: true });
    assert.throws(
      () => vault.updateMeta(ing.sha256, { userTitle: "Hijacked", allowOverwriteUserTitle: false }),
      /restricted to explicit user/,
    );
    assert.throws(
      () =>
        vault.appendNote(ing.sha256, {
          level: "overview",
          userTitle: "",
          content: "trying to clear userTitle",
          allowOverwriteUserTitle: false,
        }),
      /restricted to explicit user/,
    );
    assert.equal(vault.loadIndex().items[ing.sha256].userTitle, "Locked");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cross-process concurrent writes preserve all observations under vault lock (P0-01)", async () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, "vault");
    const img = path.join(tmp, "shared.png");
    writeTestPng(img, 80, 60, 33);
    const vault = new IrisVault(vaultDir);
    const r = vault.ingestFile(img);

    const runCli = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => {
          if (code === 0) resolve(JSON.parse(out));
          else reject(new Error(`exit ${code}: ${err}`));
        });
      });

    // Launch 4 concurrent note appends across separate OS processes
    const results = await Promise.all([
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-1", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-2", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-3", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-4", "--vault", vaultDir]),
    ]);

    const obsIds = new Set(results.map((x) => x.observationId));
    assert.equal(obsIds.size, 4);

    const finalNote = vault.readNote(r.sha256).note;
    assert.equal(finalNote.observations.length, 4);
    const texts = finalNote.observations.map((o) => o.text).sort();
    assert.deepEqual(texts, ["worker-1", "worker-2", "worker-3", "worker-4"]);
    assert.equal(vault.verify().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneCrops uses LRU only on managed filenames and protects active batch (P1-20, P2-31)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops: 2 });
    vault.ensureLayout();
    const sha = "a".repeat(64);
    const foreign = path.join(vault.cropsDir, "my-manual-file.png");
    fs.writeFileSync(foreign, "do-not-delete");

    const managed = [];
    for (let i = 0; i < 4; i++) {
      const p = path.join(vault.cropsDir, `${sha}_c_v1_${i}_0_10x10.png`);
      fs.writeFileSync(p, `crop-${i}`);
      const ts = new Date(1700000000000 + i * 1000);
      fs.utimesSync(p, ts, ts);
      managed.push(p);
    }

    // Protect oldest file managed[0]; expect managed[1] and managed[2] to be evicted
    const removed = vault.pruneCrops(new Set([managed[0]]));
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(foreign), true);
    assert.equal(fs.existsSync(managed[0]), true);
    assert.equal(fs.existsSync(managed[3]), true);
    assert.equal(fs.existsSync(managed[1]), false);
    assert.equal(fs.existsSync(managed[2]), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
