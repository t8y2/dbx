// Writes mq.js: the web client's decoder for Protocol Buffers, for mq_script.rs to run. Run
// it after its source changes, as build-mongo.mjs:
//
//   node crates/dbx-viva-ffi/js/build-mq.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const modules = process.env.DIALECT_MODULES ?? root;
const store = path.join(modules, "node_modules/.pnpm");
const { build } = createRequire(path.join(store, "x.js"))("esbuild"); // which the web client has through others

const bundle = await build({
  entryPoints: [path.join(here, "mq.ts")],
  outfile: path.join(here, "mq.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  legalComments: "none",
  format: "iife",
  globalName: "mq",
  platform: "neutral",
  mainFields: ["main"],
  target: "es2020",
  plugins: [
    {
      name: "web client",
      setup(build) {
        build.onResolve({ filter: /^@\// }, ({ path: name }) => ({ path: path.join(root, "apps/desktop/src", `${name.slice(2)}.ts`) }));
        build.onResolve({ filter: /^protobufjs$/ }, async () => {
          const [version] = (await readdir(store)).filter((name) => /^protobufjs@\d/.test(name));
          return { path: path.join(store, version, "node_modules/protobufjs/index.js") };
        });
      },
    },
  ],
});

// A test in mq_script.rs compares these with the sources, as for mongo.js.
const sources = [...Object.keys(bundle.metafile.inputs).filter((file) => !file.includes("node_modules/")).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const header = ["Made by build-mq.mjs.", `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "mq.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
