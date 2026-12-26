// Node 20 on Windows does not expand globs passed by npm's command shell.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const files = readdirSync(new URL("../test/", import.meta.url), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map(entry => "test/" + entry.name).sort();
if (!files.length) throw new Error("No test files found");
// Even an unconfigured CLI/stdio subprocess must never discover a real
// legacy archive or a developer's preferences. Adoption tests inject probes.
const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "iris-suite-")));
try {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^AGY_IRIS_/i.test(key)) delete env[key];
  Object.assign(env, { HOME: sandbox, USERPROFILE: sandbox,
    AGY_IRIS_CONFIG: join(sandbox, "settings", "config.json"),
    AGY_IRIS_VAULT: join(sandbox, "vault") });
  const result = spawnSync(process.execPath, ["--test", ...files], { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
