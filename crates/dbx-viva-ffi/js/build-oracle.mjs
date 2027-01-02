// Writes web-oracle.js: what the web client does with Oracle beyond the core, for oracle.rs
// to run. Run it after those sources change, as build.mjs:
//
//   node crates/dbx-viva-ffi/js/build-oracle.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const source = path.join(root, "apps/desktop/src");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const bundle = await build({
  entryPoints: [path.join(here, "web-oracle.ts")],
  outfile: path.join(here, "web-oracle.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  legalComments: "none",
  format: "iife",
  globalName: "webOracle",
  platform: "neutral",
  logOverride: { "import-is-undefined": "silent" }, // oracle-host.ts has only what is called
  target: "es2020",
  define: { "import.meta.url": JSON.stringify("") },
  mainFields: ["module", "main"],
  plugins: [
    {
      name: "web client",
      setup(build) {
        // What the code asks its backend for, Rust answers.
        build.onResolve({ filter: /^@\/(stores\/(connectionStore|settingsStore)|lib\/database\/productionExecutionGuard|lib\/metadata\/object(Ddl|Metadata)Cache|lib\/sql\/sqlFormatter)$/ }, () => ({ path: path.join(here, "oracle-stores.ts") }));
        build.onResolve({ filter: /^@\/(lib\/backend\/api|i18n)$/ }, () => ({ path: path.join(here, "oracle-host.ts") }));
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          for (const suffix of ["", ".ts", "/index.ts"]) {
            const file = path.join(source, name.slice(2) + suffix);
            if (/\.\w+$/.test(file) && (await access(file).then(() => true, () => false))) return { path: file, sideEffects: false };
          }
        });
        build.onResolve({ filter: /^vue$/ }, () => ({ path: path.join(here, "vue.cjs") }));
        // What the sources around it use of packages is never called here.
        build.onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => (kind === "entry-point" || name.startsWith("@/") ? undefined : { path: name, namespace: "unused", sideEffects: false }));
        build.onLoad({ filter: /./, namespace: "unused" }, () => ({ contents: "module.exports = new Proxy(Object.assign(function () {}, { default: null }), { get: () => module.exports });" }));
      },
    },
  ],
});

// A test in oracle.rs compares these with the sources, as for web-sql.js.
const sources = [...Object.keys(bundle.metafile.inputs).filter((file) => !file.startsWith("unused:") && !file.includes("node_modules/")).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const header = ["Made by build-oracle.mjs.", `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "web-oracle.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
