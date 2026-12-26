import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fixture as indexFixture } from "./index-fixture.mjs";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { parseArgs } from "../src/cli.mjs";
import { createMcpHandler, executeTool } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

test("CLI resolves --vault ahead of the environment without persisting either override", async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-cli-settings-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "prefs", "config.json");
  const explicit = path.join(home, "explicit"), saved = path.join(home, "saved");
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    AGY_IRIS_CONFIG: file, AGY_IRIS_VAULT: path.join(home, "env") };
  const preference = JSON.stringify({ schemaVersion: 1, revision: 3, locale: "en", hoverDwellMs: 0, vaultDir: saved });
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, preference);
  const ref = path.join(home, "sample.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 1, height: 1 })));
  const inspect = async (...args) => JSON.parse(await runNode(home, [CLI_PATH, "inspect", ref, ...args], undefined, env));
  assert.equal((await inspect("--vault", explicit)).vaultDir, explicit);
  assert.equal((await inspect()).vaultDir, env.AGY_IRIS_VAULT);
  assert.equal(fs.existsSync(saved), false);
  assert.equal(fs.readFileSync(file, "utf8"), preference);
});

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
  const args = [CLI_PATH, "crop", sample, "--box", "0,0,100,2200", "--overlap", "120", "--vault", vault];
  const crop = async (...flags) => JSON.parse(await runNode(tmp, [...args, ...flags]));
  const cropped = await crop("--no-pack");
  assert.equal(cropped.count, 2);
  assert.equal(cropped.crops[0].region.y + cropped.crops[0].region.h - cropped.crops[1].region.y, 120);
  const packed = await crop();
  assert.deepEqual([packed.count, packed.regionCount, packed.packed], [1, 2, true]);
  assert.deepEqual(packed.crops[0].packedRegions.map(p => p.region), cropped.crops.map(c => c.region));
  assert.equal(packed.crops[0].cached, false);
  const explicit = await crop("--pack");
  assert.deepEqual(explicit.crops, [{ ...packed.crops[0], cached: true }]);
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
  const rows = readOperations(new IrisVault(vault)).items;
  assert.deepEqual(rows.map(r => [r.source, r.strategy, r.cached]), [
    ["cli", "single", false], ["cli", "fold", false], ["cli", "pages", false],
  ]);
  assert.ok(rows.every(row => row.ref === pages.sha256.slice(0, 8)));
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
    await runCli(["inspect", sha, imgPath, "--overview", "--vault", vaultDir]);
    const direct = await runCli(["overview", sha, "--no-ruler", "--vault", vaultDir]);
    assert.equal(direct.strategy, "direct-blob");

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
    assert.equal(idx.showing, 1);
    assert.equal(idx.totalItems, 1);
    assert.equal(idx.byNoteStatus["verified-1:1"], 1);
    assert.equal(idx.byClient.agy, 1);
    assert.equal(idx.totalBlobBytes, idx.items[0].bytes);
    assert.equal(idx.indexPath, path.join(idx.vaultDir, "index.json"));
    assert.deepEqual(Object.keys(idx.items[0]).sort(), [
      "shortId", "sha256", "format", "size", "bytes", "fileMtime", "noteStatus", "userTitle", "aiTitle",
      "summary", "tags", "projects", "clients", "originalNames", "blobPath", "notePath",
    ].sort());
    assert.equal(idx.items[0].sha256, sha);
    assert.equal(idx.items[0].shortId, sha.slice(0, 12));
    assert.equal(idx.items[0].aiTitle, "AI CLI Title");

    const logFile = path.join(vaultDir, "logs", "iris.jsonl");
    const log = fs.readFileSync(logFile, "utf8");
    const ref = sha.slice(0, 8);
    const rows = log.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.ok(rows.every(row => row.source === "cli" && row.ok));
    assert.deepEqual(rows.map(r => [r.event, r.ref, r.strategy, r.cached]), [
      ["inspect", ref, undefined, undefined], ["inspect", ref, "single", false],
      ["inspect", ref, undefined, undefined], ["inspect", undefined, undefined, undefined],
      ["overview", ref, undefined, undefined], ["note", ref, undefined, undefined],
      ["note", ref, undefined, undefined], ["inspect", ref, undefined, undefined],
      ["overview", ref, "single", true], ["crop", ref, "crop", false],
      ["note", ref, undefined, undefined],
    ]);
    for (const secret of [sha, "shot.png", "CLI verified text", "Manual Title", "cid-cli-1"]) assert.ok(!log.includes(secret));
    const ver = await runCli(["verify", "--vault", vaultDir]);
    assert.equal(fs.readFileSync(logFile, "utf8"), log);
    assert.equal(ver.ok, true);
    assert.equal(ver.checkedBlobs, 1);
    assert.equal(ver.checkedNotes, 1);

    // Delete index.json and recover via rebuild-index
    fs.unlinkSync(path.join(vaultDir, "index.json"));
    const reb = await runCli(["rebuild-index", "--vault", vaultDir]);
    assert.equal(reb.ok, true);
    assert.equal(reb.rebuiltItems, 1);
    assert.equal((await runCli(["verify", "--vault", vaultDir])).ok, true);
    const [latest] = readOperations(new IrisVault(vaultDir)).items;
    assert.deepEqual([latest.event, latest.source], ["rebuild-index", "cli"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function commandFixture(t, maxCrops = 120, nodeArgs = []) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cli-boundary-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vaultDir = path.join(tmp, "vault");
  const env = { ...process.env, AGY_IRIS_VAULT: vaultDir, AGY_IRIS_MAX_CROPS: String(maxCrops) };
  const spawn = (...args) => {
    const files = ["stdout", "stderr"].map(name => path.join(tmp, name));
    const fds = files.map(file => fs.openSync(file, "w"));
    try {
      const run = spawnSync(process.execPath, [...nodeArgs, CLI_PATH, ...args], {
        cwd: tmp, stdio: ["ignore", ...fds], windowsHide: true, env, timeout: 10000,
      });
      assert.ifError(run.error);
      const [out, err] = files.map(file => fs.readFileSync(file, "utf8"));
      return { status: run.status, out: out && JSON.parse(out), err: err && JSON.parse(err) };
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
  };
  const png = (name, width) => {
    const ref = path.join(tmp, name + ".png");
    fs.writeFileSync(ref, PNG.sync.write(new PNG({ width, height: 90 })));
    return ref;
  };
  return { tmp, vaultDir, spawn, png, env };
}

test("CLI verify diagnoses configured roots without creating a vault or bypassing config boundaries", t => {
  const { tmp, vaultDir, env, spawn } = commandFixture(t);
  delete env.AGY_IRIS_VAULT;
  const config = env.AGY_IRIS_CONFIG = path.join(tmp, "prefs.json");
  const doc = { schemaVersion: 1, revision: 1, vaultDir, locale: "auto", hoverDwellMs: 400 };
  fs.writeFileSync(config, JSON.stringify(doc));
  function verify(code) {
    const { status, out, err } = spawn("verify");
    assert.equal(status, 1);
    assert.equal(err, "");
    assert.equal(out.ok, false);
    assert.equal(out.code, code);
    assert.ok(out.errors.length);
  }
  verify("VAULT_NOT_FOUND");
  assert.equal(fs.existsSync(vaultDir), false);
  fs.mkdirSync(vaultDir);
  fs.writeFileSync(path.join(vaultDir, "notes"), "not a directory");
  verify("UNSAFE_VAULT_ENTRY");
  assert.deepEqual(fs.readdirSync(vaultDir), ["notes"]);
  assert.equal(fs.readFileSync(config, "utf8"), JSON.stringify(doc));
  assert.equal(fs.existsSync(config + ".lock"), false);
  const alias = path.join(tmp, "alias");
  fs.symlinkSync(vaultDir, alias, "junction");
  fs.writeFileSync(config, JSON.stringify({ ...doc, vaultDir: alias }));
  assert.equal(spawn("verify").err.code, "VAULT_INVALID");
  fs.writeFileSync(config, JSON.stringify({ ...doc, vaultDir: tmp }));
  assert.equal(spawn("verify").err.code, "CONFIG_INVALID");
  fs.writeFileSync(config, "{");
  assert.equal(spawn("verify").err.code, "CONFIG_INVALID");
});

test("CLI rebuild-index removes publication hardlinks only with an explicit --repair-links", t => {
  for (const command of ["verify", "index", "inspect", "overview", "crop", "sheet", "note", "mcp", "help"]) {
    assert.throws(() => parseArgs([command, "--repair-links"]), /--repair-links only applies to rebuild-index/);
  }
  assert.throws(() => parseArgs(["rebuild-index", "--repair-links=true"]), /Unexpected value/);
  assert.throws(() => parseArgs(["rebuild-index", "--repair-links", "--repair-links"]), /Duplicate/);

  const { vaultDir, spawn, png } = commandFixture(t);
  const vault = new IrisVault(vaultDir);
  const { sha256, blobPath } = vault.ingestFile(png("linked", 16));
  const alias = path.join(path.dirname(blobPath), `.${sha256}.${randomUUID()}.tmp`);
  fs.linkSync(blobPath, alias);
  const refused = spawn("rebuild-index");
  assert.equal(refused.status, 1);
  assert.equal(refused.err.code, "HARDLINK_REPAIR_REQUIRED");
  assert.match(refused.err.error, /rebuild-index --repair-links/);
  assert.equal(fs.statSync(alias).nlink, 2);

  const repaired = spawn("rebuild-index", "--repair-links");
  assert.equal(repaired.status, 0);
  assert.deepEqual([repaired.out.repairedBlobLinks, repaired.out.repairedNoteLinks], [1, 0]);
  assert.equal(fs.existsSync(alias), false);
  assert.equal(fs.statSync(blobPath).nlink, 1);
  assert.equal(spawn("verify").out.ok, true);
});

test("CLI index uses MCP AND ranking before limiting, without changing totals or row shape", t => {
  const { spawn, vaultDir, png } = commandFixture(t);
  const vault = new IrisVault(vaultDir);
  const [title, summary, project] = [
    { aiTitle: "ocean", tags: ["blue"] }, { userTitle: "blue", summary: "ocean" },
    { aiTitle: "ocean", project: "blue" }, { userTitle: "deep blue" }, { aiTitle: "blue ocean", conversationId: "elsewhere" },
  ].map((meta, i) => vault.ingestFile(png("item-" + i, 10 + i), { conversationId: "thread", ...meta }));
  const args = ["index", "--query", " BLUE \tocean blue ", "--conversation-id", "Thread"];
  const { status, out } = spawn(...args);
  assert.equal(status, 0);
  assert.deepEqual([out.totalItems, out.matched, out.showing], [5, 3, 3]);
  assert.deepEqual(out.items.map(i => i.sha256), [title, summary, project].map(i => i.sha256));
  assert.ok(out.items.every(i => !("tier" in i || "missing" in i || "tokens" in i)));
  const limited = spawn(...args, "--limit", "1").out;
  assert.deepEqual([limited.matched, limited.showing, limited.items], [3, 1, out.items.slice(0, 1)]);
  assert.equal(spawn("index", "--query", "   ").status, 1);
});

test("CLI sheet preserves ordered refs, supports exact packing and logs only sheet diagnostics", t => {
  const { spawn, vaultDir, png } = commandFixture(t);
  const vault = new IrisVault(vaultDir);
  const a = vault.ingestFile(png("private-a", 55), { aiTitle: "sensitive title" });
  const b = vault.ingestFile(png("private-b", 56));
  const refs = [b.sha256.slice(0, 8), a.sha256, b.sha256].join(", ");
  const sheet = grid => spawn("sheet", "--refs", refs, "--grid", grid, "--vault", vaultDir);
  const coarse = sheet("3x4");
  assert.equal(coarse.status, 0);
  assert.deepEqual([coarse.out.mode, coarse.out.grid, coarse.out.count], ["refs", "3x4", 3]);
  const [page] = coarse.out.sheets;
  assert.equal(page.pixelExact, false);
  assert.deepEqual(page.slots.map(s => s.sha256), [b.sha256, a.sha256, b.sha256]);
  assert.ok(fs.existsSync(page.outputPath));
  assert.equal(sheet("3x4").out.sheets[0].cached, true);
  const packed = sheet("pack");
  assert.equal(packed.status, 0);
  assert.equal(packed.out.sheets[0].pixelExact, true);
  assert.deepEqual(packed.out.sheets[0].packedRegions.map(r => r.readId), ["#1", "#2", "#3"]);
  const rows = readOperations(vault).items;
  assert.deepEqual(rows.map(r => r.cached), [false, true, false]);
  assert.ok(rows.every(r => r.ok && r.event === "sheet" && r.source === "cli" && r.strategy === "sheet" && !("ref" in r)));
  const log = fs.readFileSync(path.join(vaultDir, "logs", "iris.jsonl"), "utf8");
  for (const secret of [a.sha256, b.sha256, "sensitive title", "private-a", "sheet_sh1_"]) assert.ok(!log.includes(secret));
});

test("CLI sheet browses one filtered page without exposing a process-local cursor", t => {
  const { spawn, vaultDir, png } = commandFixture(t);
  const vault = new IrisVault(vaultDir);
  const source = png("target", 71);
  const mtime = new Date("2020-03-04T12:00:00Z");
  fs.utimesSync(source, mtime, mtime);
  const { sha256 } = vault.ingestFile(source, { project: "green", tags: ["blue"], client: "agy", conversationId: "thread" });
  vault.appendNote(sha256, { level: "overview", content: "hidden needle" });
  vault.ingestFile(png("other", 72));
  const args = ["sheet", "--query=needle", "--include-observations", "--project", "green", "--tag", "blue",
    "--client", "agy", "--conversation-id=thread", "--status=overview", "--since=2020-03-04", "--until=2020-03-05",
    "--sort-by=fileMtime", "--limit=1"];
  const { status, out } = spawn(...args);
  assert.equal(status, 0);
  assert.deepEqual([out.mode, out.grid, out.count, out.matched, out.hasMore], ["browse", "2x2", 1, 1, false]);
  assert.equal(out.sheets[0].slots[0].sha256, sha256);
  assert.equal(spawn(...args.filter(arg => arg !== "--include-observations")).out.count, 0);
  const limited = spawn("sheet", "--limit", "1").out;
  assert.deepEqual([limited.count, limited.matched, limited.hasMore], [1, 2, true]);
  assert.equal("nextCursor" in limited, false);
});

test("CLI rejects sheet paths, mixed selection modes and crop-only flags without ingesting", t => {
  const { spawn, png, vaultDir } = commandFixture(t);
  const vault = new IrisVault(vaultDir);
  const { sha256 } = vault.ingestFile(png("existing", 60));
  const before = fs.readFileSync(vault.indexPath);
  for (const args of [
    ["--refs", png("unarchived", 61)], ["--refs", sha256, "--tag", "blue"],
    ["--refs", sha256, "--limit=1"], ["--refs", sha256 + ","], ["--include-observations"],
  ]) assert.equal(spawn("sheet", ...args).status, 1, args.join(" "));
  const repair = spawn("sheet", "--repair-links");
  assert.equal(repair.status, 1);
  assert.match(repair.err.error, /--repair-links only applies to rebuild-index/);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.deepEqual(parseArgs(["crop", sha256, "--grid=3X2"]).flags.grid, { cols: 3, rows: 2 });
  for (const args of [
    ["sheet", "--cursor=token"], ["sheet", "--grid=3x2"], ["sheet", "--grid=2x2", "--limit=5"],
    ["sheet", "--tag=a", "--tag=b"], ["sheet", "--pack"], ["sheet", "--refs", sha256, "--status=none"],
    ["crop", sha256, "--grid=pack"], ["index", "--refs", sha256],
  ]) assert.throws(() => parseArgs(args), args.join(" "));
});

test("P1-07: CLI index reports both a failed recovery unlock and a later EMFILE on stderr", t => {
  const { tmp, vaultDir, png, spawn } = commandFixture(t, 120, ["--import", "./fault.mjs"]);
  const vault = new IrisVault(vaultDir);
  const { sha256, notePath } = vault.ingestFile(png("pending", 12), { conversationId: "C" });
  const pending = path.join(vault.pendingDir, sha256 + ".json");
  fs.writeFileSync(pending, JSON.stringify({ schemaVersion: 1, kind: "reindex", operationId: "recovery", sha256 }));
  // Let recovery read the real note. Only fail the second read, after unlock.
  fs.writeFileSync(path.join(tmp, "fault.mjs"), `
    import fs from "node:fs";
    const { rmdirSync, readFileSync } = fs;
    fs.rmdirSync = (dir, ...args) => {
      if (dir !== ${JSON.stringify(vault.lockPath)}) return rmdirSync(dir, ...args);
      fs.readFileSync = (file, ...args) => {
        if (file === ${JSON.stringify(notePath)}) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
        return readFileSync(file, ...args);
      };
      throw new Error("unlock after reindex failed");
    };
  `);
  const { status, out, err } = spawn("index", "--conversation-id", "C");
  assert.equal(status, 1);
  assert.equal(out, "");
  assert.equal(fs.existsSync(pending), false);
  assert.ok(fs.existsSync(vault.lockPath));
  assert.deepEqual(err, {
    error: "EMFILE", code: "EMFILE", lockReleased: false, lockRecovery: "offline-lock-recovery",
    retryable: false, lockError: "unlock after reindex failed",
  });
});

test("P2-06: CLI byClient retains raw client names; MCP merges cleaned names once per image", async t => {
  const clients = ["ab", "a\ufffdb", "a\ud800b"];
  const { dir, vault, query } = indexFixture(t, [{ clients }, { clients: [clients[1]] }]);
  const cli = JSON.parse(await runNode(dir, [CLI_PATH, "index", "--vault", vault.root]));
  assert.deepEqual(cli.items.map(item => item.clients), [clients, [clients[1]]]);
  assert.deepEqual(cli.byClient, { ab: 1, [clients[1]]: 2, [clients[2]]: 1 });
  assert.deepEqual(query({ stats: true }).byClient, { ab: 2 });
});

test("CLI rejects missing values, write/read ambiguity and extra positionals before opening a vault", t => {
  const { vaultDir, spawn, png } = commandFixture(t);
  const ref = png("small", 90);
  for (const args of [
    ["note", ref, "--user-title", "--read"], ["note", ref, "--ai-title", "--level=overview"],
    ["note", ref, "--read", "--user-title=x"], ["note", ref, "--tag", "a", "--read"],
    ["note", ref, "--read", "--meta"], ["note", ref, "--level=overview", "--read", "--text=x"],
    ["note", ref, "--read", "--client=cli"], ["note", ref, "--read", "--conversation-id=x"],
    ["note", ref, "--meta", "--text=x", "--level=overview"],
    ["note", ref, "--text=x"], ["note", ref, "--full", "--region", "1,1,1,1"],
    ["overview", ref, "--layout=pages", "--ruler"], ["crop", ref, "--box", "0,,1,1"],
    ["overview", ref, "--pack"], ["inspect", ref, "--no-pack"],
    ["crop", ref, "--grid=2x1", "--pack", "--no-pack"], ["crop", ref, "--grid=2x1", "--pack=true"],
    ["crop", ref, "--box", "--grid=1x1"], ["index", "--limit", "--project=p"],
    ["inspect", ref, "--vault", "--overview"], ["inspect", ref, "--overview=true"],
    ["inspect", ...Array(21).fill(ref)], ["inspect", ref, "--no-overview", "--overview"],
    ...["note", "overview", "crop"].map(command => [command, ref, "extra"]),
    ...["index", "sheet", "verify", "rebuild-index", "mcp"].map(command => [command, "extra"]),
  ]) assert.throws(() => parseArgs(args), args.join(" "));
  const bad = spawn("note", ref, "--user-title", "--read");
  assert.equal(bad.status, 1);
  assert.match(bad.err.error, /--user-title/);
  assert.equal(fs.existsSync(vaultDir), false);

  const first = spawn("inspect", ref, "--vault=" + vaultDir, "--user-title=Original");
  assert.equal(first.status, 0);
  const [{ notePath, sha256 }] = first.out.items;
  const before = fs.readFileSync(notePath);
  assert.equal(spawn("note", sha256, "--user-title", "--read").status, 1);
  assert.equal(spawn("note", sha256, "--user-title=bad", "--read").status, 1);
  assert.deepEqual(fs.readFileSync(notePath), before);
  const literal = spawn("note", sha256, "--user-title=--read");
  assert.equal(literal.out.userTitle, "--read");
  const crop = spawn("crop", ref, "--box", "-5,-2,10,9", "--overlap=0");
  assert.equal(crop.status, 0);
  assert.deepEqual(crop.out.crops[0].region, { x: 0, y: 0, w: 5, h: 7 });
});

test("CLI preserves path whitespace, full JSON and nonzero exits on partial archive or render failures", t => {
  const { spawn, png, vaultDir } = commandFixture(t);
  png(" with-leading-space", 115);
  png("with-leading-space", 225);
  const overview = spawn("overview", " with-leading-space.png", "--layout=single", "--no-ruler");
  assert.equal(overview.status, 0);
  assert.equal(overview.out.originalSize, "115x90");
  const mixed = spawn("inspect", " with-leading-space.png", "missing.png", "--tag=" + "x".repeat(8100));
  assert.equal(mixed.status, 1);
  assert.equal(mixed.out.partial, true);
  assert.equal(mixed.out.truncated, false);
  assert.equal(mixed.out.items.length, 2);
  assert.equal(mixed.out.failed, 1);
  assert.equal(mixed.out.succeeded, 1);
  assert.equal(mixed.out.items[0].tags[0].length, 8100);
  assert.ok(mixed.out.items[1].error);
  const broken = png("bad", 100);
  fs.truncateSync(broken, 33);
  const render = spawn("inspect", broken, "--overview");
  assert.equal(render.status, 1);
  assert.equal(render.out.partial, true);
  assert.equal(render.out.overviewFailed, 1);
  assert.equal(render.out.items[0].archiveCommitted, true);
  const direct = spawn("overview", broken);
  assert.equal(direct.status, 1);
  assert.equal(direct.err.code, "RENDER_FAILED");
  assert.equal(direct.err.retryBy, "sha256");
  assert.equal(direct.err.archiveCommitted, true);
  assert.equal(direct.err.renderCompleted, false);
  assert.equal(direct.err.retryAfterMs, undefined);

  for (const unknown of ["deadbeef", "badc0ffe-private.png", "cafe1234".repeat(8)]) {
    assert.equal(spawn("note", unknown, "--read").status, 1);
  }
  const failures = readOperations(new IrisVault(vaultDir)).items.slice(0, 4);
  assert.deepEqual(failures.map(r => r.event), ["note", "note", "note", "overview"]);
  assert.ok(failures.every(r => !r.ok && r.source === "cli" && !("ref" in r) && !("cached" in r)));
  assert.doesNotMatch(fs.readFileSync(path.join(vaultDir, "logs", "iris.jsonl"), "utf8"),
    /deadbeef|badc0ffe|cafe1234|missing\.png|private\.png/);
});

test("CLI and MCP expose identical late CACHE_BUSY diagnostics; retry by SHA never re-ingests", t => {
  const { tmp, vaultDir, spawn, png } = commandFixture(t, 1);
  const previous = process.env.AGY_IRIS_MAX_CROPS;
  process.env.AGY_IRIS_MAX_CROPS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_IRIS_MAX_CROPS;
    else process.env.AGY_IRIS_MAX_CROPS = previous;
  });
  const other = path.join(tmp, "second-vault");
  const warm = png("warm", 120);
  const ref = png("later", 121);
  const first = spawn("overview", warm).out;
  executeTool("iris_overview", { ref: warm, vaultDir: other });
  const busy = spawn("overview", ref);
  assert.equal(busy.status, 1);
  assert.equal(busy.err.code, "CACHE_BUSY");
  assert.equal(busy.err.archiveCommitted, true);
  assert.equal(busy.err.renderCompleted, false);
  assert.equal(busy.err.retryBy, "sha256");
  assert.equal(busy.err.retryAfterMs, 5000);
  assert.equal(busy.err.deduplicated, false);
  const { handlePayload: run } = createMcpHandler();
  const params = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const reply = run({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "iris_overview", arguments: { ref, vaultDir: other } },
  });
  assert.equal(reply.result.isError, true);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), busy.err);
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(first.outputPath, old, old);
  assert.equal(spawn("overview", busy.err.sha256).status, 0);
  const note = JSON.parse(executeTool("iris_note", { ref: busy.err.sha256, vaultDir }).text).note;
  assert.equal(note.seenCount, 1);
});
