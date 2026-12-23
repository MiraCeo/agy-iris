#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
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

function destination(args) {
  if (args.length && (args.length !== 2 || args[0] !== "--target" || !args[1].trim() || args[1].startsWith("--"))) {
    throw new Error("Usage: node scripts/install.mjs [--target <dir>]");
  }
  const requested = path.resolve(args[1] ?? path.join(os.homedir(), ".gemini", "config", "plugins", "agy-iris"));
  const target = canonical(requested, true);
  if (contains(source, target) || contains(target, source) || path.dirname(target) === target) {
    throw new Error("Target must be a dedicated plugin directory outside the source tree");
  }
  if (process.env.AGY_IRIS_VAULT) {
    const vault = path.resolve(process.env.AGY_IRIS_VAULT);
    if (contains(requested, vault) || contains(target, canonical(vault))) {
      throw new Error("Refusing to install over AGY_IRIS_VAULT");
    }
  }
  return target;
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
}

function syncInPlace(next, target) {
  for (const name of runtime) {
    const srcPath = path.join(next, name);
    const dstPath = path.join(target, name);
    if (name.endsWith(".json")) {
      fs.copyFileSync(srcPath, dstPath);
      continue;
    }
    fs.mkdirSync(dstPath, { recursive: true });
    fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
    if (name !== "node_modules") {
      const keep = new Set(fs.readdirSync(srcPath));
      for (const existing of fs.readdirSync(dstPath)) {
        if (!keep.has(existing)) fs.rmSync(path.join(dstPath, existing), { recursive: true, force: true });
      }
    }
  }
}

function install(target) {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, ".agy-iris-"));
  const next = path.join(tmp, "next");
  const previous = path.join(tmp, "previous");
  let keepBackup = false;
  let mode = "atomic";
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
        if (err && (err.code === "EBUSY" || err.code === "EPERM")) {
          syncInPlace(next, target);
          mode = "in-place";
          return mode;
        }
        throw err;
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
    return mode;
  } finally {
    if (keepBackup) console.error(`Previous plugin preserved at ${previous}`);
    else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

try {
  const target = destination(process.argv.slice(2));
  const mode = install(target);
  console.log(`Installed agy-iris (${mode}) at ${target}`);
} catch (err) {
  console.error(`agy-iris install: ${err.message}`);
  process.exitCode = 1;
}
