// Exercise the deployment handler, killing it without running any cleanup
// handler. File-backed stdio and all paths are supplied by the isolated test.
import fs from "node:fs";
import path from "node:path";

const [target, at] = process.argv.slice(2);
if (!target || !at) throw new Error("Explicit fixture arguments required");
const { renameSync, rmSync, rmdirSync } = fs;
if (at.startsWith("atomic-")) {
  fs.renameSync = (from, to) => {
    const move = from === target && path.basename(to) === "previous";
    const publish = to === target && path.basename(from) === "next";
    if (move && at === "atomic-prepared") process.exit(86);
    renameSync(from, to);
    if (move && at === "atomic-after-move") process.exit(86);
    if (publish && at === "atomic-after-publish") process.exit(86);
  };
} else {
  if (at === "tx-link") {
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      link(from, to);
      if (to.endsWith(".tx.json") && JSON.parse(fs.readFileSync(to, "utf8")).mode !== "atomic") process.exit(86);
    };
  }
  fs.renameSync = (source, dest) => {
    if (source === target) throw Object.assign(new Error("occupied plugin root"), { code: "EBUSY" });
    if (dest.startsWith(target + path.sep) && at === "unchanged") process.exit(86);
    renameSync(source, dest);
    if (dest.startsWith(target + path.sep) && at === "partial") process.exit(86);
    if (dest === path.join(target, ".agy-iris-manifest.json") && at === "committed") process.exit(86);
  };
}
if (at === "finalization") {
  fs.rmSync = (file, opts) => {
    if (path.basename(file).startsWith(".agy-iris-staging-")) throw new Error("cleanup fault");
    rmSync(file, opts);
  };
  fs.rmdirSync = (file, opts) => {
    if (String(file).endsWith(".lock")) throw new Error("release fault");
    rmdirSync(file, opts);
  };
}
const { runDeployment } = await import("../../scripts/deployment.mjs");
process.exitCode = runDeployment(["--target", target]);
