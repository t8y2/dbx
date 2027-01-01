// Writes graph_languages.json: the words and functions of Cypher and nGQL that the editor of the
// web client knows. Run it after its profiles change, with the web client's packages installed or
// with DIALECT_MODULES naming a directory that has them:
//
//   node apps/desktop-viva/graph_languages.mjs
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const modules = process.env.DIALECT_MODULES ?? path.join(here, "../..");
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others
const languages = {};
for (const name of ["neo4j", "nebula"]) {
  const source = process.env.DBX_WEB_SOURCE ?? path.join(here, "../desktop/src");
  const bundle = await build({ entryPoints: [path.join(source, `lib/graph/profiles/${name}QueryProfile.ts`)], bundle: true, write: false, format: "esm" });
  const { default: profile } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
  languages[profile.databaseType] = { language: profile.language, keywords: profile.keywords, reserved: profile.reservedWords, functions: profile.functions.map(({ name, parameters, template }) => ({ name, parameters, template })) };
}
await writeFile(path.join(here, "graph_languages.json"), JSON.stringify(languages));
