// Node 20 on Windows does not expand globs passed by npm's command shell.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const files = readdirSync(new URL("../test/", import.meta.url), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map(entry => "test/" + entry.name).sort();
if (!files.length) throw new Error("No test files found");
const result = spawnSync(process.execPath, ["--test", ...files], { cwd, stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
