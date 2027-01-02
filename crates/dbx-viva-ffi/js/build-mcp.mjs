// Writes mcp.js: the web client's rules for the MCP settings, for mcp.rs to run. Run it after
// those sources change, as build.mjs:
//
//   node crates/dbx-viva-ffi/js/build-mcp.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const bundle = await build({
  entryPoints: [path.join(here, "mcp.ts")],
  outfile: path.join(here, "mcp.js"),
  write: false,
  metafile: true,
  bundle: true,
  minify: true,
  treeShaking: true,
  legalComments: "none",
  format: "iife",
  globalName: "mcp",
  platform: "neutral",
  target: "es2020",
  plugins: [
    {
      name: "web client",
      setup(build) {
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          const file = path.join(root, "apps/desktop/src", `${name.slice(2)}.ts`);
          return (await access(file).then(() => true, () => false)) ? { path: file, sideEffects: false } : undefined;
        });
      },
    },
  ],
});

// A test in mcp.rs compares these with the sources, as for web-sql.js.
const sources = [...Object.keys(bundle.metafile.inputs).map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
const header = ["Made by build-mcp.mjs.", `sha256 ${hash.digest("hex")}`, ...sources];
await writeFile(path.join(here, "mcp.js"), `${header.map((line) => `// ${line}\n`).join("")}${bundle.outputFiles[0].text}`);
