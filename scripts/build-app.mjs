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

const indices = new Map(Object.keys(en).map((key, i) => [key, i + 1]));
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
const marker = /(?<![\w$.])key\(\s*"([^"\\\n]*)"\s*\)/;
const messages = new RegExp([quoted, literal, marker].map(re => re.source).join("|"), "g");
export function compileMessages(source) {
  return source.replace(messages, (call, prefix, key, marked) => {
    if (marked === undefined) return indices.has(key) ? prefix + indices.get(key) : call;
    if (!indices.has(marked)) throw new Error("Missing translation for key: " + marked);
    return indices.get(marked);
  });
}

// Scan the pinned distributions. Ignore comments, quoted text, regexes and
// templates (including nested expressions) when matching declarations/braces.
const regexKeywords = new Set(["return", "case", "else", "throw", "typeof", "void"]);

function* tokens(source, start = 0) {
  const token = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[\w$]+|\S/g;
  const regex = /\/(?:\\.|[^/\\[\r\n]|\[(?:\\.|[^\]\\\r\n])*\])+\/[a-z]*/y;
  token.lastIndex = start;
  let previous, match;
  while ((match = token.exec(source))) {
    const [first] = match;
    if (first.startsWith("//") || first.startsWith("/*")) continue;
    let literal = false;
    if (first === '"' || first === "'" || first === "`") {
      literal = true;
      let i = token.lastIndex;
      for (; source[i] !== first; i++) {
        if (i >= source.length || (first !== "`" && /[\r\n]/.test(source[i]))) {
          throw new Error("Unterminated vendor string literal");
        }
        if (source[i] === "\\") i += source.startsWith("\r\n", i + 1) ? 2 : 1;
        else if (first === "`" && source.startsWith("${", i)) {
          literal = false;
          i = braceEnd(source, i + 2) - 1;
        }
      }
      token.lastIndex = i + 1;
    } else if (first === "/" && (!previous || regexKeywords.has(previous) || "(:=,!?[;{>&|^~*%<".includes(previous))) {
      regex.lastIndex = match.index;
      if (!regex.test(source)) throw new Error("Unexpected vendor regex literal");
      token.lastIndex = regex.lastIndex;
    }
    previous = source.slice(match.index, token.lastIndex);
    yield { text: previous, start: match.index, end: token.lastIndex, literal };
  }
}

function braceEnd(source, start) {
  let depth = 1;
  for (const { text, end } of tokens(source, start)) {
    if (text === "{") depth++;
    if (text === "}" && --depth === 0) return end;
  }
  throw new Error("Unbalanced vendor braces");
}

const DESCRIPTIONS = 117;
export function stripDescribeCalls(source, expectedCount = DESCRIPTIONS) {
  const stream = tokens(source);
  let previous, kept = "", offset = 0, count = 0;
  for (const token of stream) {
    if (previous?.text === "." && token.text === "describe") {
      const open = stream.next().value, arg = stream.next().value, close = stream.next().value;
      if (open?.text !== "(" || !arg?.literal || close?.text !== ")") {
        throw new Error("Expected a single pure string literal in .describe()");
      }
      kept += source.slice(offset, previous.start);
      offset = close.end;
      count++;
    }
    previous = token;
  }
  if (count !== expectedCount) throw new Error(`Expected ${expectedCount} .describe() calls, found ${count}`);
  return kept + source.slice(offset);
}

export function verifyExtAppsProtocol(source) {
  // Resolve the actual exported binding, not a date in a description or
  // another SDK constant. Both matches must begin on executable tokens.
  const exports = /export\s*\{[^}]*?\b(\w+)\s+as\s+LATEST_PROTOCOL_VERSION\b[^}]*\}/y;
  const version = /var\s+(\w+)\s*=\s*"2026-01-26"\s*[,;]/y;
  const pinned = new Set();
  let id;
  for (const { text, start } of tokens(source)) {
    if (text === "export") {
      exports.lastIndex = start;
      id = exports.exec(source)?.[1] ?? id;
    } else if (text === "var") {
      version.lastIndex = start;
      const match = version.exec(source);
      if (match) pinned.add(match[1]);
    }
  }
  if (!pinned.has(id)) {
    throw new Error("Expected ext-apps LATEST_PROTOCOL_VERSION 2026-01-26");
  }
  return true;
}

export function pruneBuildSchemas2026(source) {
  const declaration = /function\s+buildSchemas2026\s*\(\s*\)\s*\{/y;
  const matches = [];
  for (const { text, start } of tokens(source)) {
    if (text !== "function") continue;
    declaration.lastIndex = start;
    if (declaration.test(source)) matches.push([start, declaration.lastIndex]);
  }
  if (matches.length !== 1) throw new Error("Expected exactly one buildSchemas2026 declaration");
  const [[start, body]] = matches;
  return source.slice(0, start) + 'function buildSchemas2026(){throw new Error("MCP 2026-07-28 disabled")}' +
    source.slice(braceEnd(source, body));
}

// Only the locked Zod export forms and names are accepted. A renamed API
// must fail the build even if no surviving import needs that symbol.
function verifyZodExports(source, names) {
  const expected = new Set(names);
  const declaration = /export\s+(?:(function|const)\s+([\w$]+)|\{\s*processSchema\s+as\s+(process)\s*\})/y;
  let inConst = false, depth = 0;
  for (const { text, start } of tokens(source)) {
    if (inConst) {
      if ("({[".includes(text)) depth++;
      if (")}]".includes(text)) depth--;
      if (!depth && text === ",") throw new Error("Unexpected Zod export: multiple declarations");
      if (!depth && text === ";") inConst = false;
    }
    if (text !== "export") continue;
    declaration.lastIndex = start;
    const match = declaration.exec(source);
    if (!match || !expected.delete(match[2] ?? match[3])) {
      throw new Error("Unexpected Zod export: " + source.slice(start, start + 60));
    }
    inConst = match[1] === "const";
  }
  if (expected.size) throw new Error("Missing Zod exports: " + [...expected].join(", "));
}

const disabled = 'const disabled = () => { throw new Error("zod json-schema disabled"); };';
const disableExports = names => names.map(name => "export const " + name + " = disabled;").join("\n");
export function stubToJSONSchema(source) {
  const names = ["initializeContext", "handleUnrepresentable", "processSchema", "process", "extractDefs", "finalize"];
  verifyZodExports(source, [...names, "createToJSONSchemaMethod", "createStandardJSONSchemaMethod"]);
  // Reading schema["~standard"] constructs these methods even for ordinary
  // validation. Only invoking a JSON Schema converter should fail.
  return [disabled, "export const createToJSONSchemaMethod = () => disabled;",
    "export const createStandardJSONSchemaMethod = () => disabled;", disableExports(names)].join("\n");
}

export function stubJSONSchemaProcessors(source) {
  const processors = ("string number boolean bigint symbol null undefined void never any unknown date enum literal nan " +
    "templateLiteral file success custom function transform map set array object union intersection tuple record " +
    "nullable nonoptional default prefault catch pipe readonly promise optional lazy").split(" ").map(type => type + "Processor");
  verifyZodExports(source, [...processors, "toJSONSchema", "allProcessors", "aggregateChecks"]);
  // String/number/bigint getters use the real check fold and its contributors,
  // all defined before the first JSON Schema processor in the pinned module.
  const fold = /^export function aggregateChecks\(schema\) \{/m.exec(source);
  if (!fold) throw new Error("Expected Zod aggregateChecks function");
  const prefix = source.slice(0, braceEnd(source, fold.index + fold[0].length));
  return [prefix, disabled, "export const allProcessors = {};", disableExports(["toJSONSchema", ...processors])].join("\n");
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
    setup({ onStart, onLoad, onEnd }) {
      // Transform in the file namespace so the metafile still accounts for
      // every byte under the original dependency path.
      let hits;
      onStart(() => {
        hits = { extAppsFiles: 0, describedStripped: 0, protocolVerified: false,
          zodStubbedFiles: 0, clientPrunedFiles: 0, buildSchemas2026Pruned: 0 };
      });
      onLoad({ filter: /[\\/]node_modules[\\/]@modelcontextprotocol[\\/]ext-apps[\\/]dist[\\/]src[\\/]app\.js$/ }, ({ path }) => {
        const source = readFileSync(path, "utf8");
        hits.protocolVerified = verifyExtAppsProtocol(source);
        const contents = stripDescribeCalls(source);
        hits.extAppsFiles++;
        hits.describedStripped += DESCRIPTIONS;
        return { loader: "js", contents };
      });
      onLoad({ filter: /[\\/]node_modules[\\/]zod[\\/]v4[\\/]core[\\/](to-json-schema|json-schema-processors)\.js$/ }, ({ path }) => {
        const stub = path.endsWith("to-json-schema.js") ? stubToJSONSchema : stubJSONSchemaProcessors;
        const contents = stub(readFileSync(path, "utf8"));
        hits.zodStubbedFiles++;
        return { loader: "js", contents };
      });
      onLoad({ filter: /[\\/]node_modules[\\/]@modelcontextprotocol[\\/]client[\\/]dist[\\/]src-[^\\/]+\.mjs$/ }, ({ path }) => {
        const contents = pruneBuildSchemas2026(readFileSync(path, "utf8"));
        hits.clientPrunedFiles++;
        hits.buildSchemas2026Pruned++;
        return { loader: "js", contents };
      });
      onEnd(result => {
        if (result.errors.length) return;
        if (hits.extAppsFiles !== 1 || hits.describedStripped !== DESCRIPTIONS || !hits.protocolVerified ||
            hits.zodStubbedFiles !== 2 || hits.clientPrunedFiles !== 1 || hits.buildSchemas2026Pruned !== 1) {
          throw new Error("Unexpected App vendor transform counts: " + JSON.stringify(hits));
        }
      });
      onLoad({ filter: /[\\/]app[\\/][^\\/]+\.(mjs|css)$/ }, ({ path }) => {
        // Only the repository's own App modules use the catalog and CSS rewrites.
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
    preserveSymlinks: true, // Keep worktree dependency links relative in the metafile.
    charset: "utf8",
    write: false,
    metafile: true,
    minify: true,
    legalComments: "none",
    drop: ["debugger"],
    pure: ["console.debug", "console.log", "console.warn"],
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
