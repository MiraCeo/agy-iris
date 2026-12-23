import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

// Real subprocesses and stdio, without requiring Windows named-pipe access.
// All streams live in the test's private temporary directory.
export async function runNode(tmp, args, input, env = process.env) {
  const base = path.join(tmp, randomUUID());
  const output = fs.openSync(base + ".out", "wx");
  let stdin = "ignore";
  try {
    if (input !== undefined) {
      fs.writeFileSync(base + ".in", input);
      stdin = fs.openSync(base + ".in", "r");
    }
    const child = spawn(process.execPath, args, {
      stdio: [stdin, output, "inherit"], env, timeout: 15_000, windowsHide: true,
    });
    const [code, signal] = await once(child, "close");
    if (code !== 0) throw new Error(`Node exited with ${signal ?? code}: ${args[0]}`);
  } finally {
    if (stdin !== "ignore") fs.closeSync(stdin);
    fs.closeSync(output);
  }
  return fs.readFileSync(base + ".out", "utf8");
}
