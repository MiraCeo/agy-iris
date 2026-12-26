import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { en, errors } from "../app/i18n.mjs";
import { atomicWriteFile } from "../src/shared.mjs";

const root = new URL("../", import.meta.url);
const read = rel => readFileSync(new URL(rel, root), "utf8");
const CI_LIMIT = 480 * 1024;
const BUILD_LIMIT = 512 * 1024;

export function bundleBudget(bytes, check = false) {
  if (bytes > BUILD_LIMIT || (check && bytes >= CI_LIMIT)) return "fail";
  return bytes >= CI_LIMIT ? "warn" : "pass";
}

export function jsGroup(path) {
  if (path.startsWith("app/")) return "App JS";
  if (path.startsWith("src/")) return "Shared JS";
  // Include ext-apps' client and core dependencies in the SDK total.
  if (path.startsWith("node_modules/@modelcontextprotocol/")) return "MCP Apps SDK";
  if (path.startsWith("node_modules/zod/")) return "Zod";
  return "Other vendor";
}

// Only the two trusted static shells use indentation between tags. Keep
// inline spaces, all text nodes containing text and attributes verbatim.
export function compactHTML(html) {
  return html.replaceAll("\r\n", "\n").trim().replace(/>[ \t]*\n\s*</g, "><");
}

const indices = new Map(Object.keys(en).map((key, i) => [key, i]));
function compileCatalog(source) {
  const rows = Object.entries(en).map(([zh, english]) => {
    if (!english || /[|~]/.test(zh + english)) throw new Error("Invalid translation: " + zh);
    return zh + "|" + english;
  });
  const codes = Object.fromEntries(Object.entries(errors).map(([code, key]) => {
    if (!indices.has(key)) throw new Error("Missing translation for " + code);
    return [code, indices.get(key)];
  }));
  // Replace just the two data declarations. Both modes share the actual
  // translator, lazy messages, text-node bindings and locale switching.
  const data = {
    en: `Object.fromEntries(${JSON.stringify(rows.join("~"))}.split("~").map(row => row.split("|")))`,
    errors: JSON.stringify(codes),
  };
  const result = source.replace(/^export const (en|errors) = \{[\s\S]*?^\};/gm, (_, name) => {
    const value = data[name];
    delete data[name];
    return "export const " + name + " = " + value + ";";
  });
  if (Object.keys(data).length) throw new Error("Missing App catalog declaration");
  return result;
}

// Match the App's literal call convention only. Leave comments, quoted
// examples, template literals, expressions and substitution arguments alone.
const quoted = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/;
const literal = /(?<![\w$.])((?:t|msg)\(\s*|errorLabel\([\w$?.]+,\s*)"([^"\\\n]*)"(?=\s*[,)])/;
const messages = new RegExp(quoted.source + "|" + literal.source, "g");
export function compileMessages(source) {
  return source.replace(messages, (call, prefix, key) => indices.has(key) ? prefix + indices.get(key) : call);
}

const hostProperty = name => /^--(?:color|font)-/.test(name);
const declarations = css => new Set(Array.from(css.matchAll(/(--[\w-]+)\s*:/g), m => m[1]));

export function checkCSS(css, js) {
  const declared = declarations(css);
  const written = new Set(Array.from(js.matchAll(/\.setProperty\(["'](--[\w-]+)["']/g), m => m[1]));
  for (const [, name, fallback] of css.matchAll(/var\(\s*(--[\w-]+)\s*([,)])/g)) {
    if (!declared.has(name) && !written.has(name) && !(hostProperty(name) && fallback === ",")) {
      throw new Error("Unbound CSS custom property: " + name);
    }
  }
}

// Plan names once, before esbuild's concurrent loads. Reserve every existing
// name (including references) so shortening cannot hide a typo.
function cssNames(css, js) {
  const taken = new Set((css + "\n" + js).match(/--[\w-]+/g));
  const exposed = new Set(js.match(/--[\w-]+/g));
  const names = new Map();
  let i = 0;
  for (const name of declarations(css)) {
    if (hostProperty(name) || exposed.has(name) || name.length === 3) continue;
    let short;
    do { short = "--" + (i++ + 10).toString(36); } while (taken.has(short));
    names.set(name, short);
  }
  return names;
}

export function appPlugin() {
  const dir = new URL("app/", root);
  const files = new Map(readdirSync(dir).filter(name => /\.(mjs|css)$/.test(name)).sort()
    .map(name => [fileURLToPath(new URL(name, dir)), read("app/" + name)]));
  const sources = ext => [...files].filter(([file]) => file.endsWith(ext)).map(([, text]) => text).join("\n");
  const names = cssNames(sources(".css"), sources(".mjs"));
  return {
    name: "iris-app",
    setup({ onLoad }) {
      onLoad({ filter: /[\\/]app[\\/][^\\/]+\.(mjs|css)$/ }, ({ path }) => {
        // Exact repository paths only; no dependency or shared module transforms.
        if (!files.has(path)) return;
        let contents = files.get(path);
        if (path.endsWith(".css")) {
          const property = /--[\w-]+(?=\s*:)|(?<=var\(\s*)--[\w-]+/g;
          return { loader: "css", contents: contents.replace(property, name => names.get(name) ?? name) };
        }
        if (path === fileURLToPath(new URL("i18n.mjs", dir))) contents = compileCatalog(contents);
        else contents = compileMessages(contents);
        if (path === fileURLToPath(new URL("health.mjs", dir))) {
          contents = contents.replace(/root\.innerHTML = `([^`]*)`/g, (_, html) => {
            if (html.includes("${")) throw new Error("Expected a static Health template");
            return "root.innerHTML = `" + compactHTML(html) + "`";
          });
        }
        return { loader: "js", contents };
      });
    },
  };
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
    plugins: [appPlugin()],
    sourcemap: false,
  });

  const template = compactHTML(read("app/index.html"));
  const js = outputFiles.find(file => file.path.endsWith(".js"))?.text;
  const css = outputFiles.find(file => file.path.endsWith(".css"))?.text;
  if (outputFiles.length !== 2 || !js || !css || /<\/script/i.test(js) || /<\/style|@import|url\s*\(/i.test(css) ||
      ["/* IRIS_APP */", "/* IRIS_CSS */"].some(mark => template.split(mark).length !== 2)) {
    throw new Error("Expected a self-contained App script and stylesheet");
  }
  checkCSS(css, js);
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
