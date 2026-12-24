// Separate process: no exception unwinding, finally blocks, or automatic unlock.
import fs from "node:fs";
import path from "node:path";
import { IrisVault } from "../../src/vault.mjs";

const [root, file, fault] = process.argv.slice(2);
if (!root || !file || !fault) throw new Error("Explicit fixture paths and fault required");
const vault = new IrisVault(root);
const after = (name, predicate) => {
  const original = fs[name];
  fs[name] = (...args) => {
    const result = original(...args);
    if (predicate(...args)) process.exit(86);
    return result;
  };
};
let staged;
const open = fs.openSync;
fs.openSync = (file, ...args) => {
  const fd = open(file, ...args);
  if (file.startsWith(vault.blobsDir + path.sep) && file.endsWith(".tmp")) staged = fd;
  return fd;
};
after("fsyncSync", fd => fault === "staged" && fd === staged);
after("renameSync", (_, dest) =>
  (fault === "pending" && path.dirname(dest) === vault.pendingDir) ||
  (fault === "note" && dest.startsWith(vault.notesDir + path.sep)) ||
  (fault === "index" && dest === vault.indexPath));
after("linkSync", (_, dest) =>
  (fault === "blob" && dest.startsWith(vault.blobsDir + path.sep)) ||
  (fault === "note" && dest.startsWith(vault.notesDir + path.sep)));
after("unlinkSync", file => fault === "cleanup" && path.dirname(file) === vault.pendingDir);
after("rmdirSync", file => (fault === "owner" && path.dirname(file) === vault.lockPath) ||
  (fault === "unlock" && file === vault.lockPath));
vault.appendNote(file, {
  level: "overview", content: "once",
  ...(!fs.existsSync(vault.indexPath) && { userTitle: "Pinned", allowOverwriteUserTitle: true }),
});
throw new Error("Fault was not triggered");
