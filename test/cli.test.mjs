import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

test("overview-only flags fail before dispatch, even for mcp and empty commands", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cli-flags-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = path.join(tmp, "vault");
  const stderr = path.join(tmp, "stderr");
  for (const args of [
    ["mcp", "--ruler"], ["mcp", "--no-ruler"], ["mcp", "--layout", "pages"], ["mcp", "--overlap", "0"],
    ["index", "--no-ruler"], ["inspect", "--layout", "fold"], ["inspect", "--overlap", "60"],
    ["verify", "--ruler"], ["rebuild-index", "--overlap", "120"], ["--layout", "auto"],
  ]) {
    const fd = fs.openSync(stderr, "w");
    try {
      const run = spawnSync(process.execPath, [CLI_PATH, ...args, "--vault", vault], {
        stdio: ["ignore", "ignore", fd], windowsHide: true, timeout: 5000,
      });
      assert.equal(run.status, 1, args.join(" "));
    } finally {
      fs.closeSync(fd);
    }
    const message = fs.readFileSync(stderr, "utf8");
    const flag = args.find(a => a.startsWith("--"));
    assert.ok(message.includes(flag), message);
    assert.match(message, flag === "--overlap" ? /only applies to overview and crop/ : /only applies to overview/);
    assert.equal(fs.existsSync(vault), false);
  }

  // Positive regression: crop --overlap remains supported and forwards overlap to cropRef
  const sample = path.join(tmp, "tall.png");
  fs.writeFileSync(sample, PNG.sync.write(new PNG({ width: 100, height: 2200 })));
  const cropOut = await runNode(tmp, [CLI_PATH, "crop", sample, "--box", "0,0,100,2200", "--overlap", "120", "--vault", vault]);
  const cropped = JSON.parse(cropOut);
  assert.equal(cropped.count, 2);
  assert.equal(cropped.crops[0].region.y + cropped.crops[0].region.h - cropped.crops[1].region.y, 120);
});

test("overview CLI: explicit layouts, overlap units, precision and structured page-limit diagnostics", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cli-layout-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = path.join(tmp, "vault");
  const ref = path.join(tmp, "strip.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 10, height: 4473 })));
  const args = [CLI_PATH, "overview", ref, "--vault", vault, "--max-side", "256"];
  const env = { ...process.env, AGY_IRIS_MAX_CROPS: "32" };
  for (const flags of [
    ["--layout", "bad"], ["--layout", "fold", "--no-ruler"], ["--layout", "pages", "--ruler"],
    ["--layout", "single", "--overlap", "0"], ["--overlap", "120"], ["--layout", "fold", "--overlap", "129"],
  ]) {
    const run = spawnSync(process.execPath, [...args, ...flags], { stdio: "ignore", windowsHide: true, env });
    assert.equal(run.status, 1, flags.join(" "));
    assert.equal(fs.existsSync(path.join(vault, "index.json")), false);
  }
  const stderr = path.join(tmp, "stderr");
  const fd = fs.openSync(stderr, "w");
  try {
    const { status } = spawnSync(process.execPath, [...args, "--layout", "pages"], {
      stdio: ["ignore", "ignore", fd], env, windowsHide: true,
    });
    assert.equal(status, 1);
  } finally {
    fs.closeSync(fd);
  }
  const details = JSON.parse(fs.readFileSync(stderr, "utf8"));
  assert.equal(details.error, "PAGE_LIMIT_EXCEEDED");
  assert.equal(details.requiredPages, 33);
  assert.equal(details.limit, 32);
  assert.equal(fs.existsSync(path.join(vault, "index.json")), false);

  const overview = async (...flags) => JSON.parse(await runNode(tmp, [...args, ...flags], undefined, env));
  const pages = await overview("--layout", "pages", "--overlap", "0");
  assert.equal(pages.count, 18);
  assert.equal(pages.overlap, 0);
  assert.equal(pages.pixelExact, true);
  assert.equal(pages.maxNoteLevel, "verified-1:1");
  const fold = await overview("--layout", "fold", "--overlap", "30");
  assert.equal(fold.layout, "fold");
  assert.equal(fold.strips[0].src[3] - fold.strips[1].src[1], 30);
  assert.equal(fold.pixelExact, false);
  assert.equal(fold.pageCount, 33); // default pages overlap is independent of fold overlap
  assert.equal(fold.bandsOmitted, true);
  const single = await overview("--layout", "single", "--no-ruler");
  assert.equal(single.layout, "single");
  assert.equal(single.pixelExact, false);
});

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
