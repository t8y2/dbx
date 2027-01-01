// Writes web-diagnostics.js: the diagnostics of the web client's SQL editor, for
// diagnostics.rs to run. Run it after those sources change, as build.mjs:
//
//   node crates/dbx-viva-ffi/js/build-diagnostics.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const formatter = await realpath(path.join(modules, "node_modules/sql-formatter"));

const bundle = await build({
  entryPoints: [path.join(here, "web-diagnostics.ts")],
  outfile: path.join(here, "web-diagnostics.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  treeShaking: true,
  legalComments: "none",
  format: "iife",
  globalName: "webDiagnostics",
  platform: "neutral",
  target: "es2020",
  logOverride: { "import-is-undefined": "silent" }, // the host has only what is called
  define: { "import.meta.url": JSON.stringify("") }, // of a worker that is not started here
  mainFields: ["module", "main"],
  nodePaths: [path.join(modules, "node_modules"), path.join(modules, "apps/desktop/node_modules")],
  plugins: [
    {
      name: "web client",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/(backend\/api|graph\/graphQueryProfiles|mongo\/mongoSyntaxDiagnostics)$/ }, () => ({ path: path.join(here, "diagnostics-host.ts") }));
        build.onResolve({ filter: /^(vue|@dbx-app\/mongo-shell)$/ }, () => ({ path: path.join(here, "diagnostics-nothing.cjs") }));
        // The package does not export the files in dist.
        build.onResolve({ filter: /^sql-formatter(\/dist\/|$)/ }, ({ path: name }) => ({ path: path.join(formatter, name === "sql-formatter" ? "dist/esm/index.js" : name.slice("sql-formatter/".length)) }));
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          for (const suffix of ["", ".ts", "/index.ts"]) {
            const file = path.join(root, "apps/desktop/src", name.slice(2) + suffix);
            if (/\.\w+$/.test(file) && (await access(file).then(() => true, () => false))) return { path: file, sideEffects: false };
          }
        });
      },
    },
  ],
});

// A test in diagnostics.rs compares these with the sources, as for web-sql.js.
const sources = [...Object.keys(bundle.metafile.inputs).filter((file) => !file.includes("node_modules/")).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const header = ["Made by build-diagnostics.mjs. Includes parts of @codemirror and what the diagnostics use, under their licenses.", `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "web-diagnostics.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
console.log(`${bundle.outputFiles[0].text.length} bytes, ${sources.length} sources`);
if (process.env.SIZES) {
  const parts = Object.values(bundle.metafile.outputs)[0].inputs;
  console.log(Object.entries(parts).sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput).slice(0, 16).map(([file, part]) => `${part.bytesInOutput} ${file}`).join("\n"));
  console.log([...new Set(bundle.outputFiles[0].text.match(/require\w*\("[^"]+"\)/g) ?? [])].join(" "));
}
