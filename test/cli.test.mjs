import assert from "node:assert/strict";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

test("CLI end-to-end: inspect, overview, crop, note (--user-title & --project meta), index, verify, rebuild-index", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cli-"));
  const runCli = async args => JSON.parse(await runNode(tmp, [CLI_PATH, ...args]));
  try {
    const vaultDir = path.join(tmp, "vault");
    const imgPath = path.join(tmp, "shot.png");
    const png = new PNG({ width: 240, height: 160 });
    png.data.fill(150);
    fs.writeFileSync(imgPath, PNG.sync.write(png));

    const ins = await runCli([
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
    assert.equal(ins.items[0].overviewPath, undefined);
    const forced = await runCli(["inspect", sha, "--overview", "--vault", vaultDir]);
    assert.ok(fs.existsSync(forced.items[0].overviewPath));
    const skipped = await runCli(["inspect", sha, "--no-overview", "--vault", vaultDir]);
    assert.equal(skipped.items[0].overviewPath, undefined);

    // CLI note --project only executes meta (matching MCP resolveNoteAction, P2-30)
    const meta1 = await runCli(["note", sha, "--project", "extra-proj", "--vault", vaultDir]);
    assert.ok(meta1.projects.includes("extra-proj"));
    const title = await runCli(["note", sha, "--user-title", "Manual Title", "--vault", vaultDir]);
    assert.equal(title.userTitle, "Manual Title");
    assert.ok(title.projects.includes("extra-proj"));
    await runCli(["inspect", sha.slice(0, 10), "--conversation-id", "cid-cli-2", "--vault", vaultDir]);
    assert.equal((await runCli(["index", "--conversation-id", "cid-cli-2", "--vault", vaultDir])).matched, 1);

    const ov = await runCli(["overview", sha.slice(0, 12), "--vault", vaultDir]);
    assert.equal(ov.outputPath, forced.items[0].overviewPath);
    assert.equal(ov.cached, true);

    const cr = await runCli(["crop", sha, "--box", "0,0,100,80", "--vault", vaultDir]);
    assert.equal(cr.count, 1);
    assert.equal(cr.crops[0].size, "100x80");

    const nt = await runCli([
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

    const idx = await runCli(["index", "--client", "agy", "--conversation-id", "cid-cli-1", "--vault", vaultDir]);
    assert.equal(idx.matched, 1);

    const ver = await runCli(["verify", "--vault", vaultDir]);
    assert.equal(ver.ok, true);
    assert.equal(ver.checkedBlobs, 1);
    assert.equal(ver.checkedNotes, 1);

    // Delete index.json and recover via rebuild-index
    fs.unlinkSync(path.join(vaultDir, "index.json"));
    const reb = await runCli(["rebuild-index", "--vault", vaultDir]);
    assert.equal(reb.ok, true);
    assert.equal(reb.rebuiltItems, 1);
    assert.equal((await runCli(["verify", "--vault", vaultDir])).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
