import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

function runCli(args) {
  const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

test("CLI end-to-end: inspect, overview, crop, note (--user-title & --project meta), index, verify, rebuild-index", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cli-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const imgPath = path.join(tmp, "shot.png");
    const png = new PNG({ width: 240, height: 160 });
    png.data.fill(150);
    fs.writeFileSync(imgPath, PNG.sync.write(png));

    const ins = runCli([
      "inspect",
      imgPath,
      "--client",
      "agy",
      "--conversation-id",
      "cid-cli-1",
      "--project",
      "cli-proj",
      "--vault",
      vaultDir,
    ]);
    assert.equal(ins.count, 1);
    const sha = ins.items[0].sha256;

    // CLI note --project only executes meta (matching MCP resolveNoteAction, P2-30)
    const meta1 = runCli(["note", sha, "--project", "extra-proj", "--user-title", "Manual Title", "--vault", vaultDir]);
    assert.equal(meta1.userTitle, "Manual Title");
    assert.ok(meta1.projects.includes("extra-proj"));

    const ov = runCli(["overview", sha.slice(0, 12), "--vault", vaultDir]);
    assert.ok(fs.existsSync(ov.outputPath));

    const cr = runCli(["crop", sha, "--box", "0,0,100,80", "--vault", vaultDir]);
    assert.equal(cr.count, 1);
    assert.equal(cr.crops[0].size, "100x80");

    const nt = runCli([
      "note",
      sha,
      "--level",
      "verified-1:1",
      "--full",
      "--ai-title",
      "AI CLI Title",
      "--text",
      "CLI verified text",
      "--vault",
      vaultDir,
    ]);
    assert.equal(nt.noteStatus, "verified-1:1");
    assert.equal(nt.userTitle, "Manual Title");
    assert.equal(nt.aiTitle, "AI CLI Title");

    const idx = runCli(["index", "--client", "agy", "--conversation-id", "cid-cli-1", "--vault", vaultDir]);
    assert.equal(idx.matched, 1);

    const ver = runCli(["verify", "--vault", vaultDir]);
    assert.equal(ver.ok, true);
    assert.equal(ver.checkedBlobs, 1);
    assert.equal(ver.checkedNotes, 1);

    // Delete index.json and recover via rebuild-index
    fs.unlinkSync(path.join(vaultDir, "index.json"));
    const reb = runCli(["rebuild-index", "--vault", vaultDir]);
    assert.equal(reb.ok, true);
    assert.equal(reb.rebuiltItems, 1);
    assert.equal(runCli(["verify", "--vault", vaultDir]).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
