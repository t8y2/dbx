// Writes mongo.js: the web client's rules for MongoDB documents, for mongo_script.rs to
// run. Run it after those sources change, as build.mjs:
//
//   node crates/dbx-viva-ffi/js/build-mongo.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const source = path.join(root, "apps/desktop/src");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const bundle = await build({
  entryPoints: [path.join(here, "mongo.ts")],
  outfile: path.join(here, "mongo.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  legalComments: "none",
  format: "iife",
  globalName: "mongo",
  platform: "neutral",
  target: "es2020",
  plugins: [
    {
      name: "web client",
      setup(build) {
        // The application asks the servers itself.
        build.onResolve({ filter: /^@\/lib\/backend\/api$/ }, ({ path: name }) => ({ path: name, namespace: "unused", sideEffects: false }));
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          for (const suffix of ["", ".ts", "/index.ts"]) {
            const file = path.join(source, name.slice(2) + suffix);
            if (/\.\w+$/.test(file) && (await access(file).then(() => true, () => false))) return { path: file, sideEffects: false };
          }
        });
        build.onResolve({ filter: /^@dbx-app\/mongo-shell$/ }, () => ({ path: path.join(root, "packages/mongo-shell/src/index.ts"), sideEffects: false }));
        // A script of the shell is checked before it runs.
        build.onResolve({ filter: /^acorn$/ }, async () => {
          const store = path.join(modules, "node_modules/.pnpm");
          const [version] = (await readdir(store)).filter((name) => /^acorn@\d/.test(name));
          return { path: path.join(store, version, "node_modules/acorn/dist/acorn.mjs"), sideEffects: false };
        });
        // What the sources around it use of packages is never called here.
        build.onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => (kind === "entry-point" || name.startsWith("@/") ? undefined : { path: name, namespace: "unused", sideEffects: false }));
        build.onLoad({ filter: /./, namespace: "unused" }, () => ({ contents: "module.exports = new Proxy(Object.assign(function () {}, { default: null }), { get: () => module.exports });" }));
      },
    },
  ],
});

// A test in mongo_script.rs compares these with the sources, as for web-sql.js.
const sources = [...Object.keys(bundle.metafile.inputs).filter((file) => !file.startsWith("unused:") && !file.includes("node_modules/")).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const header = ["Made by build-mongo.mjs.", `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "mongo.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
