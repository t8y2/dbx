// Writes nacos.js: the web client's rules for the configurations of Nacos, for nacos.rs to
// run. Run it after those sources change, as build.mjs:
//
//   node crates/dbx-viva-ffi/js/build-nacos.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const bundle = await build({
  entryPoints: [path.join(here, "nacos.ts")],
  outfile: path.join(here, "nacos.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  treeShaking: true,
  legalComments: "none",
  format: "iife",
  globalName: "nacos",
  platform: "neutral",
  target: "es2020",
  mainFields: ["module", "main"],
  nodePaths: [path.join(modules, "node_modules")],
  plugins: [
    {
      name: "web client",
      setup(build) {
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          const file = path.join(root, "apps/desktop/src", `${name.slice(2)}.ts`);
          return (await access(file).then(() => true, () => false)) ? { path: file, sideEffects: false } : undefined;
        });
        // Of the editor only the grammars are used, and none of its view.
        build.onResolve({ filter: /^@codemirror\/(view|autocomplete)$/ }, ({ path: name }) => ({ path: name, namespace: "unused", sideEffects: false }));
        build.onLoad({ filter: /./, namespace: "unused" }, () => ({
          contents: `const any = new Proxy(function () {}, { get: (_, name) => (name === Symbol.toPrimitive ? () => "" : any) });
            module.exports = Object.fromEntries("${["Decoration", "Direction", "EditorView", "GutterMarker", "ViewPlugin", "WidgetType", "completeFromList", "gutter", "ifNotIn", "keymap", "logException", "snippetCompletion"].join(" ")}".split(" ").map((name) => [name, any]));`,
        }));
      },
    },
  ],
});

// A test in nacos.rs compares these with the sources, as for web-sql.js.
const sources = [...Object.keys(bundle.metafile.inputs).filter((file) => !file.startsWith("unused:") && !file.includes("node_modules/")).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const packages = "Includes yaml, smol-toml, fast-xml-parser, diff, @lezer and parts of @codemirror, under the MIT, ISC and BSD-3-Clause licenses.";
const header = [`Made by build-nacos.mjs. ${packages}`, `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "nacos.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
