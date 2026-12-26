#!/usr/bin/env node
/**
 * Command-line interface for agy-iris (Immutable Raw Image Store for Antigravity).
 * Shares core vault/imaging/action-resolution logic with the Stdio MCP server.
 */

import { cropRef, overviewRef, layoutOptions } from "./imaging.mjs";
import { resolveConfig } from "./config.mjs";
import { SERVER_INFO, inspectReport, isDirectExecution, needsRecovery, resolveNoteAction, startStdioServer, toolError } from "./mcp-server.mjs";
import { IrisVault } from "./vault.mjs";
import { recordResult, resultDiagnostics } from "./operation-log.mjs";

function printHelp() {
  console.log(`agy-iris v${SERVER_INFO.version} — Immutable Raw Image Store for Antigravity (CLI & Stdio MCP)

Usage:
  agy-iris inspect <path-or-ref...> [--overview|--no-overview] [--client agy] [--via local-path] [--conversation-id <cid>] [--project <name>] [--tag <t>] [--user-title "..."] [--vault <dir>]
  agy-iris overview <ref> [--layout auto|single|fold|pages] [--overlap 120] [--ruler|--no-ruler] [--mode auto|integer] [--max-side 2000] [--vault <dir>]
  agy-iris crop <ref> --box x,y,w,h [--box ...] [--overlap 60] [--no-auto-tile] [--pack|--no-pack] [--vault <dir>]
  agy-iris crop <ref> --grid COLSxROWS [--overlap 60] [--no-auto-tile] [--pack|--no-pack] [--vault <dir>]
  agy-iris note <ref> [--read] [--vault <dir>]
  agy-iris note <ref> --level overview|verified-1:1 --text "..." [--region x,y,w,h|--full] [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>] [--client agy] [--model <m>] [--conversation-id <cid>]
  agy-iris note <ref> --meta [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>]
  agy-iris index [--client <c>] [--project <p>] [--tag <t>] [--status none|overview|verified-1:1] [--conversation-id <cid>] [--query <q>] [--sort-by lastSeenAt|fileMtime] [--limit 30] [--vault <dir>]
  agy-iris verify [--vault <dir>]
  agy-iris rebuild-index [--repair-links] [--vault <dir>]
  agy-iris mcp [--vault <dir>]

Options with values also accept --name=value. Use -- to end options.
Stop all writers before using --repair-links to remove verified publication temp hardlinks.
Crop overlap always defaults to 60 px (120 suggested for long strips).
Grid extends each internal edge by overlap, sharing 2×overlap.
CLI notes have no MCP delivery history: when 1:1 evidence is required, cropEvidence is "unverified".

Environment:
  AGY_IRIS_CONFIG     Absolute preferences file (default: ~/.agy-iris/config.json)
  AGY_IRIS_VAULT      Override saved vault directory (default: ~/.agy-iris-vault)
  AGY_IRIS_MAX_CROPS  LRU limit for managed derived files in crops/ (default: 120)
  AGY_IRIS_MAX_CROP_BYTES  LRU byte limit for managed derived files in crops/ (default: 268435456 / 256 MiB)
  AGY_IRIS_OVERVIEW_MAX_SIDE  Overview budget in pixels (256..2000, default: 2000)
`);
}

function parseBoxString(raw) {
  const parts = raw.split(",").map(s => s.trim() ? Number(s) : NaN);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    throw new Error(`Invalid box "${raw}" — expected "x,y,w,h"`);
  }
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function parseGridString(raw) {
  const m = /^(\d+)[xX](\d+)$/.exec(String(raw).trim());
  if (!m) throw new Error(`Invalid grid "${raw}" — expected "COLSxROWS" (e.g., 2x2)`);
  return { cols: Number(m[1]), rows: Number(m[2]) };
}

// Every accepted flag has one spelling, scope and conversion rule. Repeated
// options are permitted only for lists; aliases share the same destination.
const sourceCommands = "inspect overview crop note";
const definitions = {
  "--help": ["help", "*", true], "-h": ["help", "*", true],
  "--vault": ["vault", "*"],
  "--client": ["client", sourceCommands + " index"],
  "--conversation-id": ["conversationId", sourceCommands + " index"],
  "--project": ["project", sourceCommands + " index"],
  "--via": ["via", "inspect"],
  "--tag": ["tags", "inspect note index", String, true],
  "--user-title": ["userTitle", "inspect note"],
  "--overview": ["overview", "inspect", true], "--no-overview": ["overview", "inspect", false],
  "--ruler": ["ruler", "overview", true], "--no-ruler": ["ruler", "overview", false],
  "--layout": ["layout", "overview"], "--mode": ["mode", "overview"],
  "--max-side": ["maxSide", "overview", integer],
  "--overlap": ["overlap", "overview crop", integer],
  "--box": ["boxes", "crop", parseBoxString, true], "--grid": ["grid", "crop", parseGridString],
  "--no-auto-tile": ["autoTile", "crop", false],
  "--pack": ["pack", "crop", true], "--no-pack": ["pack", "crop", false],
  "--read": ["read", "note", true], "--meta": ["meta", "note", true],
  "--full": ["region", "note", "full"],
  "--region": ["region", "note", raw => raw === "full" ? raw : parseBoxString(raw)],
  "--text": ["text", "note"], "--level": ["level", "note"], "--model": ["model", "note"],
  "--ai-title": ["aiTitle", "note"], "--summary": ["summary", "note"],
  "--status": ["status", "index"], "--sort-by": ["sortBy", "index"],
  "--limit": ["limit", "index", integer], "--query": ["query", "index"],
  "--repair-links": ["repairLinks", "rebuild-index", true],
};

function integer(raw, name) {
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("Invalid " + name);
  return Number(raw);
}

function takeValue(name, inline, next) {
  // A leading minus is valid for crop coordinates. A literal option-like
  // string must be attached with "=", never consumed from another switch.
  if (inline === undefined && (next === undefined || next.startsWith("--") || next === "-h")) {
    throw new Error("Missing value for " + name);
  }
  const value = inline ?? next;
  if (!value.trim() && name !== "--user-title") throw new Error("Empty value for " + name);
  return value;
}

const arity = { overview: 1, crop: 1, note: 1, index: 0, verify: 0, "rebuild-index": 0, mcp: 0, help: 0 };

export function parseArgs(argv) {
  const positionals = [], used = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq < 0 ? token : token.slice(0, eq);
    if (!Object.hasOwn(definitions, name)) throw new Error("Unknown option: " + name);
    const [key, scope, convert = String, repeat] = definitions[name];
    used.push([name, scope]);
    if (!repeat && Object.hasOwn(flags, key)) throw new Error("Duplicate or conflicting option: " + name);
    let value = convert;
    if (typeof convert === "function") {
      const raw = takeValue(name, eq < 0 ? undefined : token.slice(eq + 1), argv[i + 1]);
      if (eq < 0) i++;
      value = convert(raw, name);
    } else if (eq >= 0) throw new Error("Unexpected value for " + name);
    if (repeat) (flags[key] ??= []).push(value);
    else flags[key] = value;
  }
  const [command = "", ...rest] = positionals;
  for (const [name, scope] of used) {
    if (scope !== "*" && !scope.split(" ").includes(command)) {
      throw new Error(name + " only applies to " + scope.replaceAll(" ", " and "));
    }
  }
  if (!flags.help && command) {
    if (command === "inspect") {
      if (!rest.length || rest.length > 20 || (flags.overview && rest.length > 3)) {
        throw new Error("inspect requires 1..20 refs (at most 3 with --overview)");
      }
    } else {
      if (!Object.hasOwn(arity, command)) throw new Error("Unknown command: " + command);
      if (rest.length !== arity[command]) throw new Error(command + " expects " + arity[command] + " positional arguments");
    }
    if (rest.some(ref => !ref.trim())) throw new Error("Expected a non-empty image reference");
    if (command === "overview") layoutOptions(flags);
    if (command === "crop") {
      const { boxes, grid, overlap } = flags;
      if (!!boxes === !!grid || boxes?.length > 32) throw new Error("Provide 1..32 --box values or one --grid");
      if (overlap < 0) throw new Error("Invalid --overlap");
      if (grid && (grid.cols < 1 || grid.cols > 8 || grid.rows < 1 || grid.rows > 8 || grid.cols * grid.rows > 32)) {
        throw new Error("Invalid --grid");
      }
    }
    if (command === "note") {
      const action = resolveNoteAction(flags);
      if (action === "append") {
        if (flags.meta || !["overview", "verified-1:1"].includes(flags.level)) {
          throw new Error("--text requires --level overview|verified-1:1 and excludes --meta");
        }
        const region = flags.region;
        if (region && region !== "full" && (region.x < 0 || region.y < 0 || !Object.values(region).every(Number.isSafeInteger))) {
          throw new Error("Invalid --region");
        }
      } else if (flags.level || flags.region || flags.model) {
        throw new Error("--level, --region, --full and --model require --text");
      }
    }
    if (command === "index") {
      if (flags.status && !["none", "overview", "verified-1:1"].includes(flags.status)) throw new Error("Invalid --status");
      if (flags.sortBy && !["lastSeenAt", "fileMtime"].includes(flags.sortBy)) throw new Error("Invalid --sort-by");
      if (flags.tags?.length > 1 || flags.limit < 1 || flags.limit > 100) throw new Error("Expected one --tag and --limit 1..100");
    }
  }
  return { command, rest, flags };
}

function main() {
  const { command, rest, flags } = parseArgs(process.argv.slice(2));
  if (!command || flags.help || command === "help") return printHelp();
  if (command === "mcp") return startStdioServer({ vaultDir: flags.vault });
  const vault = new IrisVault(resolveConfig({ vaultDir: flags.vault, forVerify: command === "verify" }).root);
  const started = performance.now();
  let result;
  try {
    result = runCommand(vault, command, rest, flags);
  } catch (err) {
    if (command !== "verify") recordResult(vault, command, started, null, err, { source: "cli" });
    throw err;
  }
  if (command !== "verify") recordResult(vault, command, started, result, undefined, {
    source: "cli", ...resultDiagnostics(command, result),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false || result.failed || result.partial || needsRecovery(result)) process.exitCode = 1;
}

function runCommand(vault, command, rest, flags) {
  const ref = rest[0];
  const meta = {
    client: flags.client || "cli", conversationId: flags.conversationId, project: flags.project,
    tags: flags.tags, via: flags.via, aiTitle: flags.aiTitle, summary: flags.summary,
    userTitle: flags.userTitle, allowOverwriteUserTitle: flags.userTitle !== undefined,
  };
  let result;
  if (command === "inspect") {
    result = inspectReport(vault, vault.inspect(rest, { ...meta, overview: flags.overview }));
  } else if (command === "overview") {
    result = overviewRef(vault, ref, flags, meta);
  } else if (command === "crop") {
    result = cropRef(vault, ref, flags, meta);
  } else if (command === "note") {
    const action = resolveNoteAction(flags);
    if (action === "read") result = vault.readNote(ref);
    else if (action === "meta") result = vault.updateMeta(ref, meta);
    else result = vault.appendNote(ref, {
      ...meta, level: flags.level, content: flags.text, region: flags.region, model: flags.model,
    });
  } else if (command === "index") {
    result = vault.queryIndex({ ...flags, tag: flags.tags?.[0], noteStatus: flags.status });
  } else if (command === "verify") result = vault.verify();
  else if (command === "rebuild-index") result = vault.rebuildIndex({ repairLinks: flags.repairLinks });

  return result;
}

if (isDirectExecution(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(JSON.stringify(toolError(err)));
    process.exitCode = 1;
  }
}
