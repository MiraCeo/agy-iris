import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { atomicWriteFile } from "../src/shared.mjs";

const root = new URL("../", import.meta.url);
const read = rel => readFileSync(new URL(rel, root), "utf8");
const version = JSON.parse(read("package.json")).version;
const { outputFiles } = await build({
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
if (Buffer.byteLength(html) > 512 * 1024 || /(?:https?|wss?|ftp):\/\/|sourceMappingURL|localStorage|indexedDB|<link\b|<(?:script|img|iframe)\b[^>]*\bsrc\s*=/i.test(html)) {
  throw new Error("IRIS App exceeds its size, inline-only or storage budget");
}
// Tests can verify the actual bundler output without rewriting the checkout
// under concurrent staging / deployment tests.
const check = process.argv.includes("--check");
if (check) {
  if (read("assets/app.html") !== html) throw new Error("Stale assets/app.html; run npm run build:app");
} else atomicWriteFile(fileURLToPath(new URL("assets/app.html", root)), html);
console.log(`${check ? "Verified" : "Built"} assets/app.html (${Buffer.byteLength(html)} bytes)`);
