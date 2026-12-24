#!/usr/bin/env node
/**
 * Command-line interface for agy-iris (Immutable Raw Image Store for Antigravity).
 * Shares core vault/imaging/action-resolution logic with the Stdio MCP server.
 */

import { cropRef, overviewRef } from "./imaging.mjs";
import { SERVER_INFO, resolveNoteAction, startStdioServer } from "./mcp-server.mjs";
import { InvalidParamsError, IrisVault } from "./vault.mjs";

function printHelp() {
  console.log(`agy-iris v${SERVER_INFO.version} — Immutable Raw Image Store for Antigravity (CLI & Stdio MCP)

Usage:
  agy-iris inspect <path-or-ref...> [--overview|--no-overview] [--client agy] [--via local-path] [--conversation-id <cid>] [--project <name>] [--tag <t>] [--user-title "..."] [--vault <dir>]
  agy-iris overview <ref> [--layout auto|single|fold|pages] [--overlap 120] [--ruler|--no-ruler] [--mode auto|integer] [--max-side 2000] [--vault <dir>]
  agy-iris crop <ref> --box x,y,w,h [--box ...] [--overlap 60] [--no-auto-tile] [--vault <dir>]
  agy-iris crop <ref> --grid COLSxROWS [--overlap 60] [--no-auto-tile] [--vault <dir>]
  agy-iris note <ref> [--read] [--vault <dir>]
  agy-iris note <ref> --level overview|verified-1:1 --text "..." [--region x,y,w,h|--full] [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>] [--client agy] [--model <m>] [--conversation-id <cid>]
  agy-iris note <ref> --meta [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>]
  agy-iris index [--client <c>] [--project <p>] [--tag <t>] [--status none|overview|verified-1:1] [--conversation-id <cid>] [--query <q>] [--sort-by lastSeenAt|fileMtime] [--limit 30] [--vault <dir>]
  agy-iris verify [--vault <dir>]
  agy-iris rebuild-index [--vault <dir>]
  agy-iris mcp [--vault <dir>]

Environment:
  AGY_IRIS_VAULT      Override default vault directory (default: D:\\agy-iris-vault)
  AGY_IRIS_MAX_CROPS  LRU limit for managed derived files in crops/ (default: 120)
  AGY_IRIS_OVERVIEW_MAX_SIDE  Overview budget in pixels (256..2000, default: 2000)
`);
}

function parseBoxString(raw) {
  const parts = String(raw).split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid box "${raw}" — expected "x,y,w,h"`);
  }
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function parseGridString(raw) {
  const m = /^(\d+)[xX](\d+)$/.exec(String(raw).trim());
  if (!m) throw new Error(`Invalid grid "${raw}" — expected "COLSxROWS" (e.g., 2x2)`);
  return { cols: Number(m[1]), rows: Number(m[2]) };
}

export function parseArgs(argv) {
  const positionals = [];
  const flags = {
    tags: [],
    boxes: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      flags.help = true;
    } else if (a === "--overview" || a === "--no-overview") {
      if (flags.overview !== undefined) throw new Error("Specify only one overview flag");
      flags.overview = a === "--overview";
    } else if (a === "--ruler" || a === "--no-ruler") {
      if (flags.ruler !== undefined) throw new Error("Specify only one ruler flag");
      flags.ruler = a === "--ruler";
    } else if (a === "--layout" && i + 1 < argv.length) {
      flags.layout = argv[++i];
    } else if (a === "--no-auto-tile") {
      flags.autoTile = false;
    } else if (a === "--read") {
      flags.read = true;
    } else if (a === "--meta") {
      flags.meta = true;
    } else if (a === "--full") {
      if (flags.region !== undefined) throw new Error("--full and --region are mutually exclusive");
      flags.region = "full";
    } else if (a === "--vault" && i + 1 < argv.length) {
      flags.vault = argv[++i];
    } else if (a === "--client" && i + 1 < argv.length) {
      flags.client = argv[++i];
    } else if (a === "--via" && i + 1 < argv.length) {
      flags.via = argv[++i];
    } else if (a === "--conversation-id" && i + 1 < argv.length) {
      flags.conversationId = argv[++i];
    } else if (a === "--model" && i + 1 < argv.length) {
      flags.model = argv[++i];
    } else if (a === "--project" && i + 1 < argv.length) {
      flags.project = argv[++i];
    } else if (a === "--tag" && i + 1 < argv.length) {
      flags.tags.push(argv[++i]);
    } else if (a === "--mode" && i + 1 < argv.length) {
      flags.mode = argv[++i];
    } else if (a === "--max-side" && i + 1 < argv.length) {
      flags.maxSide = Number(argv[++i]);
    } else if (a === "--box" && i + 1 < argv.length) {
      flags.boxes.push(parseBoxString(argv[++i]));
    } else if (a === "--grid" && i + 1 < argv.length) {
      flags.grid = parseGridString(argv[++i]);
    } else if (a === "--overlap" && i + 1 < argv.length) {
      const overlap = argv[++i];
      if (!overlap.trim() || !Number.isSafeInteger(Number(overlap))) throw new Error("Invalid --overlap");
      flags.overlap = Number(overlap);
    } else if (a === "--level" && i + 1 < argv.length) {
      flags.level = argv[++i];
    } else if (a === "--text" && i + 1 < argv.length) {
      flags.text = argv[++i];
    } else if (a === "--region" && i + 1 < argv.length) {
      if (flags.region !== undefined) throw new Error("--full and --region are mutually exclusive");
      const val = argv[++i];
      flags.region = val === "full" ? "full" : parseBoxString(val);
    } else if (a === "--ai-title" && i + 1 < argv.length) {
      flags.aiTitle = argv[++i];
    } else if (a === "--user-title" && i + 1 < argv.length) {
      flags.userTitle = argv[++i];
    } else if (a === "--summary" && i + 1 < argv.length) {
      flags.summary = argv[++i];
    } else if (a === "--status" && i + 1 < argv.length) {
      flags.status = argv[++i];
    } else if (a === "--query" && i + 1 < argv.length) {
      flags.query = argv[++i];
    } else if (a === "--sort-by" && i + 1 < argv.length) {
      flags.sortBy = argv[++i];
    } else if (a === "--limit" && i + 1 < argv.length) {
      flags.limit = Number(argv[++i]);
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }
  const command = positionals[0] || "";
  if (command !== "overview") {
    if (flags.ruler !== undefined) throw new Error(`${flags.ruler ? "--ruler" : "--no-ruler"} only applies to overview`);
    if (flags.layout !== undefined) throw new Error("--layout only applies to overview");
  }
  if (flags.overlap !== undefined && command !== "overview" && command !== "crop") {
    throw new Error("--overlap only applies to overview and crop");
  }
  if (flags.overview !== undefined && command !== "inspect") {
    throw new Error("--overview and --no-overview only apply to inspect");
  }
  return { command, rest: positionals.slice(1), flags };
}

function main() {
  const { command, rest, flags } = parseArgs(process.argv.slice(2));
  if (!command || flags.help || command === "help") {
    printHelp();
    process.exit(0);
  }

  if (command === "mcp") {
    if (flags.vault) process.env.AGY_IRIS_VAULT = flags.vault;
    startStdioServer();
    return;
  }

  const vault = new IrisVault(flags.vault);

  if (command === "inspect") {
    if (rest.length === 0) throw new Error("inspect requires at least one file path or sha256 ref");
    const meta = {
      client: flags.client || "cli", via: flags.via, conversationId: flags.conversationId,
      project: flags.project, tags: flags.tags, userTitle: flags.userTitle,
      allowOverwriteUserTitle: flags.userTitle !== undefined,
    };
    const items = vault.inspect(rest, { ...meta, overview: flags.overview });
    console.log(JSON.stringify({ vaultDir: vault.root, count: items.length, items }, null, 2));
    if (items.some(item => item.error)) process.exitCode = 1;
    return;
  }

  if (command === "overview") {
    if (!rest[0]) throw new Error("overview requires a sha256 ref or file path");
    if (flags.mode !== undefined && !["integer", "auto"].includes(flags.mode)) throw new Error("Invalid --mode");
    if (flags.maxSide !== undefined && !Number.isSafeInteger(flags.maxSide)) throw new Error("Invalid --max-side");
    const res = overviewRef(vault, rest[0], {
      layout: flags.layout,
      overlap: flags.overlap,
      ruler: flags.ruler,
      mode: flags.mode,
      maxSide: flags.maxSide,
    }, {
      client: flags.client || "cli",
      conversationId: flags.conversationId,
      project: flags.project,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "crop") {
    if (!rest[0]) throw new Error("crop requires a sha256 ref or file path");
    const res = cropRef(vault, rest[0], {
      boxes: flags.boxes.length > 0 ? flags.boxes : undefined,
      grid: flags.grid,
      ...(flags.overlap !== undefined && { overlap: flags.overlap }),
      autoTile: flags.autoTile !== false,
    }, {
      client: flags.client || "cli",
      conversationId: flags.conversationId,
      project: flags.project,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "note") {
    if (!rest[0]) throw new Error("note requires a sha256 ref or file path");
    const action = resolveNoteAction({
      read: flags.read,
      meta: flags.meta,
      text: flags.text,
      aiTitle: flags.aiTitle,
      userTitle: flags.userTitle,
      summary: flags.summary,
      tags: flags.tags,
      project: flags.project,
    });
    if (action !== "append" && (flags.level !== undefined || flags.region !== undefined || flags.text !== undefined)) {
      throw new Error("--level, --region and --full require a note with --text");
    }
    if (action === "read") {
      const res = vault.readNote(rest[0]);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (action === "meta") {
      const res = vault.updateMeta(rest[0], {
        userTitle: flags.userTitle,
        aiTitle: flags.aiTitle,
        summary: flags.summary,
        tags: flags.tags,
        project: flags.project,
        client: flags.client || "cli",
        conversationId: flags.conversationId,
        allowOverwriteUserTitle: flags.userTitle !== undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.indexUpdated === false) process.exitCode = 1;
      return;
    }
    const res = vault.appendNote(rest[0], {
      level: flags.level,
      content: flags.text,
      region: flags.region,
      userTitle: flags.userTitle,
      aiTitle: flags.aiTitle,
      summary: flags.summary,
      tags: flags.tags,
      project: flags.project,
      client: flags.client || "cli",
      model: flags.model,
      conversationId: flags.conversationId,
      allowOverwriteUserTitle: flags.userTitle !== undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.indexUpdated === false) process.exitCode = 1;
    return;
  }

  if (command === "index") {
    const res = vault.queryIndex({
      client: flags.client,
      project: flags.project,
      tag: flags.tags[0],
      noteStatus: flags.status,
      conversationId: flags.conversationId,
      query: flags.query,
      sortBy: flags.sortBy,
      limit: flags.limit,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "verify") {
    const res = vault.verify();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "rebuild-index") {
    const res = vault.rebuildIndex();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof InvalidParamsError && err.details
    ? JSON.stringify(err.details)
    : `agy-iris error: ${err.message}`);
  process.exit(1);
}
