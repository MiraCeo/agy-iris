#!/usr/bin/env node
/**
 * Unconditional Stdio MCP entrypoint for agy-iris.
 * Safe when mounted via Windows directory junctions or symlinks (no import.meta.url path check).
 */
import { startStdioServer } from "./mcp-server.mjs";

await startStdioServer();
