// Writes dialects.json: the words the SQL editor of the web client highlights and
// completes, by database type. Run it after its sources change, with the web client's
// packages installed or with DIALECT_MODULES naming a directory that has them:
//
//   node apps/desktop-viva/dialects.mjs
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const source = path.join(here, "../desktop/src");
const modules = process.env.DIALECT_MODULES ?? path.join(here, "../..");
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

// The completion vocabulary is private to its module.
const internals = "activeSqlKeywords, activeFunctionSignatures, getFunctionDescriptions, DATA_TYPE_KEYWORDS, HIGH_FREQUENCY_KEYWORDS, DDL_ONLY_KEYWORDS, WINDOW_FUNCTIONS, DUAL_ROLE_SQL_KEYWORDS";
const bundle = await build({
  stdin: {
    contents: `import { ${internals} } from "@/lib/sql/sqlCompletion"; export const completion = { ${internals} }; export { createDbxCodeMirrorSqlDialect as dialect } from "@/lib/editor/codemirrorSqlDialect"; export * as langSql from "@codemirror/lang-sql";`,
    resolveDir: here,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  nodePaths: [path.join(modules, "node_modules")],
  plugins: [
    {
      name: "web client",
      setup(build) {
        build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
          for (const suffix of ["", ".ts", "/index.ts"]) {
            const file = path.join(source, name.slice(2) + suffix);
            if (await readFile(file).catch(() => null)) return { path: file, sideEffects: false };
          }
          return { path: name, external: true };
        });
        // Other packages belong to parts of the web client that are left out with them.
        build.onResolve({ filter: /^[^./]/ }, ({ path: name }) => (/^(@codemirror|@lezer|@marijn|style-mod|w3c-keyname|crelt)(\/|$)/.test(name) ? undefined : { path: name, external: true, sideEffects: false }));
        build.onLoad({ filter: /sqlCompletion\.ts$/ }, async ({ path: file }) => ({ contents: `${await readFile(file, "utf8")}\nexport { ${internals} };`, loader: "ts" }));
      },
    },
  ],
});
const { completion, dialect, langSql } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

const dialectOf = { sqlserver: "sqlserver", oracle: "oracle", clickhouse: "clickhouse" };
const mysql = ["mysql", "doris", "starrocks", "manticoresearch", "goldendb", "gbase"];
const types = [...mysql, "postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss", "questdb", "oracle", "dameng", "yashandb", "oscar", "oceanbase-oracle", "sqlite", "rqlite", "turso", "sqlserver", "clickhouse", "duckdb", "jdbc"];

const words = (text) => [...new Set((text ?? "").toLowerCase().split(/\s+/).filter(Boolean))].sort().join(" ");
const descriptions = completion.getFunctionDescriptions();
const dialects = [];
const byType = {};
for (const type of types) {
  const { spec } = dialect(langSql, dialectOf[type] ?? (mysql.includes(type) ? "mysql" : "postgres"), type);
  const signatures = completion.activeFunctionSignatures(type);
  const entry = {
    keywords: words(spec.keywords),
    types: words(spec.types),
    builtins: words(spec.builtin),
    identifierQuotes: spec.identifierQuotes ?? '"',
    backslashEscapes: !!spec.backslashEscapes,
    hashComments: !!spec.hashComments,
    complete: completion.activeSqlKeywords(type).filter((word) => !(signatures.has(word) && !completion.DATA_TYPE_KEYWORDS.has(word) && !completion.DUAL_ROLE_SQL_KEYWORDS.has(word)) && !completion.WINDOW_FUNCTIONS.has(word)),
    // The parameters a completed call is filled with.
    functions: Object.fromEntries([...signatures].map(([name, parameters]) => [name, parameters.join(", ")])),
  };
  const found = dialects.findIndex((other) => JSON.stringify(other) === JSON.stringify(entry));
  byType[type] = found >= 0 ? found : dialects.push(entry) - 1;
}
const list = (set) => [...set].sort();
const output = { types: byType, dialects, dataTypes: list(completion.DATA_TYPE_KEYWORDS), frequent: list(completion.HIGH_FREQUENCY_KEYWORDS), ddl: list(completion.DDL_ONLY_KEYWORDS), functionDetails: Object.fromEntries(descriptions) };
await writeFile(path.join(here, "dialects.json"), JSON.stringify(output, null, 1) + "\n");
