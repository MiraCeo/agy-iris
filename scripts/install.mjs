#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deployRuntime } from "./deployment.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--target" || !args[1].trim() || args[1].startsWith("--"))) {
    throw new Error("Usage: node scripts/install.mjs [--target <dir>]");
  }
  const source = fileURLToPath(new URL("../", import.meta.url));
  const requested = args[1] ?? path.join(os.homedir(), ".gemini", "config", "plugins", "agy-iris");
  const result = deployRuntime(source, requested, process.env.AGY_IRIS_VAULT);
  if (!result.cleanupCompleted || !result.lockReleased) {
    console.log(JSON.stringify(result));
    process.exitCode = 1;
  } else {
    console.log(`Installed agy-iris (${result.mode}) at ${result.target}`);
    if (result.backupPath) console.log(`Retained v0.1.2 migration backupPath: ${result.backupPath}`);
  }
} catch (err) {
  console.error(err.details ? JSON.stringify({ error: err.message, ...err.details }) : `agy-iris install: ${err.message}`);
  process.exitCode = 1;
}
