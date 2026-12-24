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
const html = template.replace("/* IRIS_CSS */", () => css).replace("/* IRIS_APP */", () => js);
if (Buffer.byteLength(html) > 384 * 1024 || /sourceMappingURL|localStorage|indexedDB|<link\b|<(?:script|img|iframe)\b[^>]*\bsrc\s*=/i.test(html)) {
  throw new Error("IRIS App exceeds its size, inline-only or storage budget");
}
atomicWriteFile(fileURLToPath(new URL("assets/app.html", root)), html);
console.log(`Built assets/app.html (${Buffer.byteLength(html)} bytes)`);
