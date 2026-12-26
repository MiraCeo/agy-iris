// Materialize historical runtime files byte-for-byte without a checkout,
// npm install, network or any access to a real deployment directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const appRuntime = ["assets/app.html", "src/app-router.mjs", "src/app-upload.mjs", "src/app-images.mjs",
  "src/image-worker.mjs", "src/operation-log.mjs"];
export const catalogRuntime = [...appRuntime, "src/index-query.mjs", "src/consumption.mjs", "src/app-catalog.mjs"];
export const release032Rev = "d63c6031f39d6b87b614599de4ac459bc8e41ec3";
export const release032Files = [...catalogRuntime, "src/config.mjs", "src/prewarm.mjs"];

export function release032(t, tmp, vault, options) {
  return historicalInstaller(t, tmp, vault, release032Rev, release032Files, options);
}

// Only a local source export may skip a release or use the schema-v1 fallback.
export function hasHistoricalObject(git, object) {
  const probe = git(["cat-file", "-e", object], "ignore");
  if (probe.status === 0) return true;
  if (process.env.CI !== undefined || fs.existsSync(path.join(root, ".git")) ||
      git(["rev-parse", "--git-dir"], "ignore").status === 0) {
    throw new Error(`Required historical Git object unavailable: ${object}. Check Git and fetch full history (fetch-depth: 0).`,
      { cause: probe.error });
  }
  return false;
}

export async function historicalInstaller(t, tmp, vault, rev, extraFiles = [], { skipMissing = true } = {}) {
  const git = (args, stdio) => spawnSync("git", args, {
    cwd: root, windowsHide: true, stdio, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", AGY_IRIS_VAULT: vault },
  });
  const object = rev + ":scripts/deployment.mjs";
  if (!hasHistoricalObject(git, object)) {
    if (skipMissing) t.skip("Local source export without historical Git object: " + object);
    return;
  }
  const source = path.join(tmp, rev);
  for (const rel of ["scripts/deployment.mjs", "package.json", "package-lock.json", "plugin.json", "mcp_config.json", "assets/logo.svg",
    "rules/AGENTS.md", "src/cli.mjs", "src/headers.mjs", "src/imaging.mjs", "src/mcp-entry.mjs",
    "src/mcp-server.mjs", "src/shared.mjs", "src/vault.mjs", ...extraFiles]) {
    const dest = path.join(source, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const fd = fs.openSync(dest, "wx");
    try {
      const result = git(["show", rev + ":" + rel], ["ignore", fd, "inherit"]);
      assert.ifError(result.error);
      assert.equal(result.status, 0, rel);
    } finally { fs.closeSync(fd); }
  }
  for (const dep of ["jpeg-js", "pngjs"]) {
    fs.cpSync(path.join(root, "node_modules", dep), path.join(source, "node_modules", dep), { recursive: true });
  }
  // npm's installed-tree lock was included by the old recursive copier.
  const hiddenLock = "node_modules/.package-lock.json";
  if (rev.startsWith("7e41dea")) {
    fs.copyFileSync(new URL("./npm-0.1.2-installed.json", import.meta.url), path.join(source, hiddenLock));
  } else {
    const installed = JSON.parse(fs.readFileSync(path.join(source, "package-lock.json"), "utf8"));
    delete installed.packages[""];
    fs.writeFileSync(path.join(source, hiddenLock), JSON.stringify(installed, null, 2) + "\n");
  }
  const old = await import(pathToFileURL(path.join(source, "scripts", "deployment.mjs")));
  return { source, hiddenLock, old };
}
