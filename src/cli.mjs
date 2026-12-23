#!/usr/bin/env node
/**
 * Command-line interface for agy-iris (Immutable Raw Image Store for Antigravity).
 * Shares core vault/imaging/action-resolution logic with the Stdio MCP server.
 */

import { generateCrops, generateOverview } from "./imaging.mjs";
import { resolveNoteAction, startStdioServer } from "./mcp-server.mjs";
import { IrisVault } from "./vault.mjs";

function printHelp() {
  console.log(`agy-iris v0.1.0 — Immutable Raw Image Store for Antigravity (CLI & Stdio MCP)

Usage:
  agy-iris inspect <path-or-ref...> [--client agy] [--via local-path] [--conversation-id <cid>] [--project <name>] [--tag <t>] [--user-title "..."] [--vault <dir>]
  agy-iris overview <ref> [--no-ruler] [--mode auto|integer] [--max-side 2000] [--vault <dir>]
  agy-iris crop <ref> --box x,y,w,h [--box ...] [--overlap 60] [--no-auto-tile] [--vault <dir>]
  agy-iris crop <ref> --grid COLSxROWS [--overlap 60] [--vault <dir>]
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
    } else if (a === "--no-ruler") {
      flags.ruler = false;
    } else if (a === "--no-auto-tile") {
      flags.autoTile = false;
    } else if (a === "--read") {
      flags.read = true;
    } else if (a === "--meta") {
      flags.meta = true;
    } else if (a === "--full") {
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
      flags.overlap = Number(argv[++i]);
    } else if (a === "--level" && i + 1 < argv.length) {
      flags.level = argv[++i];
    } else if (a === "--text" && i + 1 < argv.length) {
      flags.text = argv[++i];
    } else if (a === "--region" && i + 1 < argv.length) {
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
  return { command: positionals[0] || "", rest: positionals.slice(1), flags };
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
    const items = rest.map((entry) => {
      if (/^[0-9a-f]{8,64}$/i.test(entry.trim())) {
        const hasMetaUpdate = Boolean(flags.project) || flags.tags.length > 0 || flags.userTitle !== undefined;
        if (hasMetaUpdate) {
          vault.updateMeta(entry, {
            project: flags.project,
            tags: flags.tags,
            userTitle: flags.userTitle,
            client: flags.client || "cli",
            conversationId: flags.conversationId,
            allowOverwriteUserTitle: flags.userTitle !== undefined,
          });
        }
        const existing = vault.resolveRef(entry, { autoIngest: false });
        return vault.buildInspectResult(existing, { deduplicated: true });
      }
      return vault.ingestFile(entry, {
        client: flags.client || "cli",
        via: flags.via || "local-path",
        conversationId: flags.conversationId,
        project: flags.project,
        tags: flags.tags,
        userTitle: flags.userTitle,
        allowOverwriteUserTitle: flags.userTitle !== undefined,
      });
    });
    console.log(JSON.stringify({ vaultDir: vault.root, count: items.length, items }, null, 2));
    return;
  }

  if (command === "overview") {
    if (!rest[0]) throw new Error("overview requires a sha256 ref or file path");
    const item = vault.resolveRef(rest[0], {
      autoIngest: true,
      client: flags.client || "cli",
      conversationId: flags.conversationId,
      project: flags.project,
    });
    const res = generateOverview(vault, item, {
      ruler: flags.ruler !== false,
      mode: flags.mode || "auto",
      maxSide: flags.maxSide,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "crop") {
    if (!rest[0]) throw new Error("crop requires a sha256 ref or file path");
    const item = vault.resolveRef(rest[0], {
      autoIngest: true,
      client: flags.client || "cli",
      conversationId: flags.conversationId,
      project: flags.project,
    });
    const res = generateCrops(vault, item, {
      boxes: flags.boxes.length > 0 ? flags.boxes : undefined,
      grid: flags.grid,
      overlap: flags.overlap,
      autoTile: flags.autoTile !== false,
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
  console.error(`agy-iris error: ${err.message}`);
  process.exit(1);
}
