import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWriteFile } from "../src/shared.mjs";

const root = new URL("../", import.meta.url);
const read = rel => readFileSync(new URL(rel, root), "utf8");
const CI_LIMIT = 480 * 1024;
const BUILD_LIMIT = 512 * 1024;

export function bundleBudget(bytes, check = false) {
  if (bytes > BUILD_LIMIT || (check && bytes >= CI_LIMIT)) return "fail";
  return bytes >= CI_LIMIT ? "warn" : "pass";
}

function jsGroup(path) {
  if (path.startsWith("app/")) return "App JS";
  if (path.startsWith("src/")) return "Shared JS";
  // Include ext-apps' client and core dependencies in the SDK total.
  if (path.startsWith("node_modules/@modelcontextprotocol/")) return "MCP Apps SDK";
  if (path.startsWith("node_modules/zod/")) return "Zod";
  return "Other vendor";
}

function attribution(metafile, shell, inlineDelta) {
  const groups = {
    "App JS": 0, "Shared JS": 0, "MCP Apps SDK": 0, Zod: 0, "Other vendor": 0,
    "App CSS": 0, "Bundler overhead": 0, "HTML shell": shell, "Inline transformation delta": inlineDelta,
  };
  const js = [], css = [];
  for (const [name, output] of Object.entries(metafile.outputs)) {
    const isCSS = name.endsWith(".css");
    groups["Bundler overhead"] += output.bytes;
    for (const [input, { bytesInOutput: bytes }] of Object.entries(output.inputs)) {
      const path = input.replaceAll("\\", "/");
      if (!/^(?:app|src|node_modules)\//.test(path) || path.includes("../")) {
        throw new Error("Expected repository-relative App inputs");
      }
      groups[isCSS ? "App CSS" : jsGroup(path)] += bytes;
      groups["Bundler overhead"] -= bytes;
      (isCSS ? css : js).push({ path, bytes });
    }
  }
  const top = (entries, n) => entries
    .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, n).map(({ path, bytes }) => `  ${bytes} B  ${path}`);
  return [
    ...Object.entries(groups).map(([name, bytes]) => `${name}: ${bytes} B`),
    "Top 5 JS:", ...top(js, 5),
    "Top 3 CSS:", ...top(css, 3),
  ].join("\n");
}

async function buildApp(check) {
  const version = JSON.parse(read("package.json")).version;
  const { outputFiles, metafile } = await build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: ["app/app.mjs", "app/style.css"],
    outdir: "assets",
    define: { IRIS_APP_VERSION: JSON.stringify(version) },
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    charset: "utf8",
    write: false,
    metafile: true,
    minify: true,
    sourcemap: false,
  });

  const template = read("app/index.html").replaceAll("\r\n", "\n");
  const js = outputFiles.find(file => file.path.endsWith(".js"))?.text;
  const css = outputFiles.find(file => file.path.endsWith(".css"))?.text;
  if (outputFiles.length !== 2 || !js || !css || /<\/script/i.test(js) || /<\/style|@import|url\s*\(/i.test(css) ||
      ["/* IRIS_APP */", "/* IRIS_CSS */"].some(mark => template.split(mark).length !== 2)) {
    throw new Error("Expected a self-contained App script and stylesheet");
  }
  // The locked SDK contains an example origin, JSON Schema identifiers and
  // an IPv6 parser template. Drop the example; serialize only known non-fetch
  // identifiers with JSON slash escapes (the SVG namespace must remain exact).
  // Anything else fails the build. The document CSP also blocks network I/O.
  const inline = js.replaceAll("https://*.example.com", "*.example.com")
    .replace(/https?:\/\/(?=json-schema\.org\/draft(?:\/2019-09|\/2020-12|-07|-04)\/schema#?"|www\.w3\.org\/2000\/svg"|\[\$\{\w+\}\])/g,
      uri => uri.replaceAll("/", "\\/"));
  const html = template.replace("/* IRIS_CSS */", () => css).replace("/* IRIS_APP */", () => inline);
  if (/(?:https?|wss?|ftp):\/\/|sourceMappingURL|localStorage|indexedDB|<link\b|<(?:script|img|iframe)\b[^>]*\bsrc\s*=/i.test(html)) {
    throw new Error("Expected an inline-only App without browser storage");
  }

  const shell = template.replace("/* IRIS_CSS */", "").replace("/* IRIS_APP */", "");
  const report = attribution(metafile, Buffer.byteLength(shell), Buffer.byteLength(inline) - Buffer.byteLength(js));
  const bytes = Buffer.byteLength(html);
  const budget = bundleBudget(bytes, check);
  if (budget === "fail") {
    const limit = check ? `< ${CI_LIMIT} B (480 KiB)` : `<= ${BUILD_LIMIT} B (512 KiB)`;
    throw new Error(`App bundle is ${bytes} B; expected ${limit}\n${report}`);
  }
  if (budget === "warn") console.warn(`App bundle is ${bytes} B; CI requires < ${CI_LIMIT} B (480 KiB)`);

  // Compare raw bytes without rewriting the checkout during concurrent deployment tests.
  const file = fileURLToPath(new URL("assets/app.html", root));
  if (check) {
    if (!readFileSync(file).equals(Buffer.from(html))) throw new Error("Stale assets/app.html; run npm run build:app");
  } else atomicWriteFile(file, html);
  const hash = createHash("sha256").update(html).digest("hex");
  console.log(`${check ? "Verified" : "Built"} assets/app.html (${bytes} bytes, ${(bytes / 1024).toFixed(2)} KiB)`);
  console.log(`SHA-256: ${hash}\n${report}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await buildApp(process.argv.includes("--check"));
}
