import fs from "node:fs";
import path from "node:path";

const runtime = ["package.json", "plugin.json", "mcp_config.json", "rules", "assets", "src", "node_modules"];
const excluded = new Set([".git", "test", "docs", "scripts"]);

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

// Resolve existing ancestors, including junctions above a not-yet-created path.
function canonical(requested, rejectLink = false) {
  let ancestor = requested;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    if (path.dirname(ancestor) === ancestor) throw new Error(`Volume unavailable: ${requested}`);
    ancestor = path.dirname(ancestor);
  }
  if (rejectLink && fs.lstatSync(ancestor).isSymbolicLink()) throw new Error("Refusing a symlink or junction target");
  return path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, requested));
}

function destination(source, requested, vaultDir) {
  const target = canonical(requested, true);
  if (contains(source, target) || contains(target, source) || path.dirname(target) === target) {
    throw new Error("Target must be a dedicated plugin directory outside the source tree");
  }
  if (vaultDir) {
    const vault = path.resolve(vaultDir);
    if (contains(requested, vault) || contains(target, canonical(vault))) {
      throw new Error("Refusing to install over AGY_IRIS_VAULT");
    }
  }
  return target;
}

// Runtime directories (especially node_modules) may contain a vault from
// another session. Never follow a junction out of the deployment while scanning.
function assertNoVault(dir, entries = fs.readdirSync(dir, { withFileTypes: true })) {
  const names = new Set(entries.map(entry => entry.name.toLowerCase()));
  const blobs = names.has("blobs");
  const notes = names.has("notes");
  if (names.has(".agy-iris.lock") || names.has(".vault.lock") ||
      (names.has("index.json") && (blobs || notes)) || (blobs && notes)) {
    throw new Error(`Refusing to replace a directory containing a vault: ${dir}`);
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) assertNoVault(file);
    else if (!entry.isFile()) throw new Error(`Refusing to replace a link or special file: ${file}`);
  }
}

function assertReplaceable(target) {
  if (!fs.lstatSync(target).isDirectory()) throw new Error("Expected a dedicated plugin directory");
  const entries = fs.readdirSync(target, { withFileTypes: true });
  if (!entries.length) return;
  for (const entry of entries) {
    const { name } = entry;
    if (!runtime.includes(name) || !(name.endsWith(".json") ? entry.isFile() : entry.isDirectory())) {
      throw new Error(`Refusing to replace unexpected entry: ${path.join(target, name)}`);
    }
    if (name === "rules") {
      for (const rule of fs.readdirSync(path.join(target, name), { withFileTypes: true })) {
        if (!rule.isFile() || rule.name !== "AGENTS.md") throw new Error(`Refusing to replace local rule: ${rule.name}`);
      }
    } else if (name === "src") {
      for (const item of fs.readdirSync(path.join(target, name), { withFileTypes: true })) {
        if (!item.isFile() || !item.name.endsWith(".mjs")) throw new Error(`Refusing to replace unexpected src entry: ${item.name}`);
      }
    } else if (name === "assets") {
      for (const item of fs.readdirSync(path.join(target, name), { withFileTypes: true })) {
        if (!item.isFile() || !/\.(svg|png)$/i.test(item.name)) throw new Error(`Refusing to replace unexpected asset entry: ${item.name}`);
      }
    }
  }
  if (!entries.some(e => e.name === "plugin.json") ||
      JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).name !== "agy-iris") {
    throw new Error("Refusing to replace an unrelated nonempty directory");
  }
  assertNoVault(target, entries);
}

// A recursive copy is a merge. Remove files introduced by a failed update as
// well as stale files on a successful update, including nested dependencies.
function removeExtras(source, target) {
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const saved = path.join(source, entry.name);
    const live = path.join(target, entry.name);
    if (!fs.lstatSync(saved, { throwIfNoEntry: false })) {
      fs.rmSync(live, { recursive: true, force: true, maxRetries: 3 });
    } else if (entry.isDirectory()) {
      removeExtras(saved, live);
    }
  }
}

function writeRuntime(next, target) {
  for (const name of runtime) {
    const srcPath = path.join(next, name);
    const dstPath = path.join(target, name);
    if (name.endsWith(".json")) fs.copyFileSync(srcPath, dstPath);
    else fs.cpSync(srcPath, dstPath, { recursive: true });
  }
  removeExtras(next, target);
}

// A sharing violation may persist on the file that stopped the update. Do not
// reopen unchanged files for writing while rolling back the rest of the tree.
function needsRestore(saved, live) {
  const old = fs.lstatSync(saved);
  if (old.isDirectory()) return true;
  const current = fs.lstatSync(live, { throwIfNoEntry: false });
  return !current?.isFile() || current.size !== old.size ||
    !fs.readFileSync(saved).equals(fs.readFileSync(live));
}

function syncInPlace(next, target, previous) {
  // The snapshot must be complete before the first write to the occupied root.
  const options = { recursive: true, preserveTimestamps: true };
  fs.cpSync(target, previous, options);
  try {
    writeRuntime(next, target);
  } catch (updateError) {
    try {
      fs.cpSync(previous, target, { ...options, filter: needsRestore });
      removeExtras(previous, target);
    } catch (rollbackError) {
      const failure = new AggregateError([updateError, rollbackError],
        `Update failed (${updateError.message}); rollback failed (${rollbackError.message}). Backup: ${previous}`);
      failure.backup = previous;
      throw failure;
    }
    throw updateError;
  }
}

// Explicit paths only. CLI defaults and environment handling belong to the entrypoint.
export function deployRuntime(sourceDir, targetDir, vaultDir) {
  if (!targetDir?.trim()) throw new Error("A target directory is required");
  const source = fs.realpathSync(sourceDir);
  const target = destination(source, path.resolve(targetDir), vaultDir);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, ".agy-iris-"));
  const next = path.join(tmp, "next");
  const previous = path.join(tmp, "previous");
  let keepBackup = false;
  try {
    fs.mkdirSync(next);
    for (const name of runtime) {
      fs.cpSync(path.join(source, name), path.join(next, name), {
        recursive: true,
        filter(src) {
          if (excluded.has(path.basename(src))) return false;
          if (fs.lstatSync(src).isSymbolicLink()) throw new Error(`Refusing runtime link: ${src}`);
          return true;
        },
      });
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(next, "package.json"), "utf8"));
    for (const dependency of Object.keys(pkg.dependencies)) {
      if (!fs.existsSync(path.join(next, "node_modules", dependency, "package.json"))) {
        throw new Error(`Missing ${dependency}; run npm install first`);
      }
    }
    // Sibling staging keeps both renames on one volume. Fall back to in-place sync on Windows EBUSY (live MCP cwd lock).
    if (fs.existsSync(target)) {
      assertReplaceable(target);
      try {
        fs.renameSync(target, previous);
        keepBackup = true;
      } catch (err) {
        if (err.code !== "EBUSY" && err.code !== "EPERM") throw err;
        try {
          syncInPlace(next, target, previous);
        } catch (failure) {
          keepBackup = failure.backup === previous;
          throw failure;
        }
        return { target, mode: "in-place" };
      }
    }
    try {
      fs.renameSync(next, target);
      keepBackup = false;
    } catch (err) {
      if (keepBackup) {
        fs.renameSync(previous, target); // A failed rollback leaves the backup intact.
        keepBackup = false;
      }
      throw err;
    }
    return { target, mode: "atomic" };
  } finally {
    if (keepBackup) console.error(`Previous plugin preserved at ${previous}`);
    else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}
