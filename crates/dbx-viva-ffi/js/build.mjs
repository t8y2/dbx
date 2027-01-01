// Writes web-sql.js, web-ai.js, web-tables.js and web-docs.js: what of the web client's SQL editor, its
// AI assistant, its menus of tables and its data dictionary has no counterpart in dbx-core, for script.rs,
// ai_context.rs, tables.rs and docs.rs to run. Run it after those sources change, with the web client's
// packages installed or with DIALECT_MODULES naming a directory that has them:
//
//   node crates/dbx-viva-ffi/js/build.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { withLookahead } from "./lookahead.js";

const here = import.meta.dirname;
const source = path.join(here, "../../../apps/desktop/src");
const modules = process.env.DIALECT_MODULES ?? path.join(here, "../../..");
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others
const formatter = await realpath(path.join(modules, "node_modules/sql-formatter"));
const markdown = await realpath(path.join(modules, "node_modules/marked")); // for the export of a chat
const parser = createRequire(path.join(formatter, "x.js")).resolve("nearley");

// What the AI code asks its backend for, Rust answers.
const host = new Set(["@/lib/backend/api", "@/lib/metadata/tableMetadataReads", "@/i18n"]);

async function write(name, globalName, hosted) {
  const bundle = await build({
    entryPoints: [path.join(here, `${name}.ts`)],
    outfile: path.join(here, `${name}.js`),
    write: false,
    metafile: true,
    bundle: true,
    minify: true,
    legalComments: "none",
    format: "iife",
    globalName,
    platform: "neutral",
    logOverride: { "import-is-undefined": "silent" }, // host.ts has only what is called
    target: "es2020",
    define: { "import.meta.url": JSON.stringify("") }, // of a worker that is not started here
    mainFields: ["module", "main"],
    plugins: [
      {
        name: "web client",
        setup(build) {
          if (name === "web-docs") {
            build.onResolve({ filter: /(useExportTracker|renderDataDictionaryPdf|saveDataDictionaryFile)$/ }, () => ({ path: path.join(here, "docs-host.ts") }));
            build.onResolve({ filter: /^fflate$/ }, () => ({ path: path.join(modules, "node_modules/fflate/esm/browser.js") }));
          }
          if (name === "web-tables") build.onResolve({ filter: /\/readOnlyWriteAccess$/ }, () => ({ path: path.join(here, "read-only.ts") }));
          build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
            if (hosted && host.has(name.replace(/\.ts$/, ""))) return { path: path.join(here, "host.ts") };
            for (const suffix of ["", ".ts", "/index.ts"]) {
              const file = path.join(source, name.slice(2) + suffix);
              if (
                /\.\w+$/.test(file) &&
                (await access(file).then(
                  () => true,
                  () => false,
                ))
              )
                return { path: file, sideEffects: false };
            }
          });
          build.onLoad({ filter: /sql-formatter\/dist\/esm\/lexer\/regexFactory\.js$/ }, async ({ path: file }) => ({
            contents: (await readFile(file, "utf8")).replace("export const reservedWord =", "export const reservedWord = fastWords(").replace("'iuy');\n};", "'iuy');\n});") + `\nimport { fastWords } from ${JSON.stringify(path.join(here, "fast-words.js"))};`,
          }));
          build.onLoad({ filter: /nearley\/lib\/nearley\.js$/ }, async ({ path: file }) => ({
            contents: `const { canFollow } = require(${JSON.stringify(path.join(here, "lookahead.js"))});\n${withLookahead(await readFile(file, "utf8"))}`,
          }));
          // One copy of the formatter and its parser, also where the web client has its own
          // packages beside its sources. The package does not export the files in dist.
          build.onResolve({ filter: /^sql-formatter(\/dist\/|$)/ }, ({ path: name }) => ({ path: path.join(formatter, name === "sql-formatter" ? "dist/esm/index.js" : name.slice("sql-formatter/".length)) }));
          build.onResolve({ filter: /^nearley$/ }, () => ({ path: parser }));
          if (hosted) {
            build.onResolve({ filter: /^vue$/ }, () => ({ path: path.join(here, "vue.cjs") }));
            build.onResolve({ filter: /^marked$/ }, () => ({ path: path.join(markdown, "lib/marked.esm.js") }));
          }
          // What the sources around it use is left out with them.
          build.onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => (kind === "entry-point" || name.startsWith("@/") ? undefined : { path: name, external: true, sideEffects: false }));
        },
      },
    ],
  });

  // A test in script.rs compares these with the sources, so the bundle does not go stale
  // unnoticed. A source it does not know of can only come in through one that changed.
  const root = path.join(here, "../../..");
  const inputs = Object.keys(bundle.metafile.inputs).map((file) => path.relative(root, path.resolve(file)));
  const sources = [...inputs.filter((file) => !file.includes("node_modules")), path.relative(root, import.meta.filename)].sort();
  const hash = createHash("sha256");
  for (const file of sources) hash.update(await readFile(path.join(root, file)));
  const { version } = JSON.parse(await readFile(path.join(formatter, "package.json"), "utf8"));
  const header = [`Made by build.mjs. Includes ${name === "web-docs" ? "fflate," : name === "web-ai" ? "marked," : "sql-formatter and nearley, both"} under the MIT license.`, ...(name === "web-sql" ? [`sql-formatter ${version}`] : []), `sha256 ${hash.digest("hex")}`, ...sources];
  await writeFile(path.join(here, `${name}.js`), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
}

await write("web-sql", "webSql", false);
await write("web-ai", "webAi", true);
await write("web-tables", "webTables", true);
await write("web-docs", "webDocs", true);
