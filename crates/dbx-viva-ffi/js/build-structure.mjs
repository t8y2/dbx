// Writes what of the web client's table editor the native client needs: structure_rules.json
// of the app, which has what it knows about the databases whose rules are not written out in
// table_structure.go, and starrocks.js, which reads what a StarRocks table is from its DDL.
// Run it after those sources change, with the web client's packages installed or with
// DIALECT_MODULES naming a directory that has them:
//
//   node crates/dbx-viva-ffi/js/build-structure.mjs
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const here = import.meta.dirname;
const root = path.join(here, "../../..");
const source = path.join(root, "apps/desktop/src");
const modules = process.env.DIALECT_MODULES ?? root;
const { build } = createRequire(path.join(modules, "node_modules/.pnpm/x.js"))("esbuild"); // which the web client has through others

const entry = `
import manifest from "../../dbx-core/assets/database-drivers.manifest.json";
import { supportsTableStructureEditing } from "@/lib/database/databaseFeatureSupport";
import { defaultNewColumnDataType, getDataTypeOptions, getDefaultLengthForType, isDataTypeLengthDisabled, supportsTableStructureExtendedProperties } from "@/lib/table/tableStructureEditorState";
import { getTableStructureCapabilities } from "@/lib/table/tableStructureCapabilities";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";

// table_structure.go has its own entries for these.
const written = new Set(["postgres", "mysql", "sqlite", "sqlserver", "oracle", "dameng", "kingbase", "clickhouse", "duckdb"]);

export const rules = Object.fromEntries(
  manifest.drivers
    .filter(({ dbType }) => !written.has(dbType) && supportsTableStructureEditing(dbType))
    .map(({ dbType, label }) => {
      const can = getTableStructureCapabilities(dbType);
      const listed = getTableMetadataCapabilities(dbType);
      const types = getDataTypeOptions(dbType);
      return [
        dbType,
        {
          label,
          dialect: can.dialect,
          columns: can.alterNullability || can.alterDefault,
          comments: can.comment,
          moves: can.reorderColumn,
          indexes: listed.indexes,
          foreignKeys: listed.foreignKeys,
          editsForeignKeys: can.foreignKey,
          constraints: listed.constraints,
          editsIndexes: can.createIndex || can.dropIndex,
          indexType: can.indexType,
          indexExtras: can.indexInclude || can.indexComment,
          concurrent: can.indexConcurrent,
          indexFilter: can.indexFilter,
          extended: supportsTableStructureExtendedProperties(dbType),
          alterType: can.alterType,
          column: defaultNewColumnDataType(dbType, types),
          // The length a type starts with, or null when it takes none.
          types: types.map((name) => [name, isDataTypeLengthDisabled(dbType, name) ? null : getDefaultLengthForType(dbType, name)]),
        },
      ];
    }),
);
`;

const webClient = {
  name: "web client",
  setup(build) {
    build.onResolve({ filter: /^@\// }, async ({ path: name }) => {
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
    // What the sources around it use is left out with them.
    build.onResolve({ filter: /^[^./]/ }, ({ path: name, kind }) => (kind === "entry-point" || name.startsWith("@/") ? undefined : { path: name, external: true, sideEffects: false }));
  },
};

async function bundled(contents, options) {
  return build({
    stdin: { contents, resolveDir: here, sourcefile: "entry.ts", loader: "ts" },
    outfile: "bundle.js", // not written
    write: false,
    metafile: true,
    treeShaking: true,
    bundle: true,
    platform: "neutral",
    logLevel: "silent",
    plugins: [webClient],
    ...options,
  });
}

const table = await bundled(entry, { format: "esm", target: "es2022" });
const { rules } = await import(`data:text/javascript;base64,${Buffer.from(table.outputFiles[0].text).toString("base64")}`);
const starrocks = await bundled(
  `import { starRocksAlterOptionsFromDdl } from "@/lib/table/starrocksAlterOptions";
export const alterOptions = (ddl: string, version: string) => JSON.stringify(starRocksAlterOptionsFromDdl(ddl, version || undefined));`,
  { format: "iife", globalName: "starrocks", target: "es2020", minify: true, legalComments: "none" },
);
await writeFile(path.join(here, "starrocks.js"), `// Made by build-structure.mjs.\n${starrocks.outputFiles[0].text}`);

// A test in table_structure_rules.rs compares these with the sources, so the rules do not
// go stale unnoticed.
const inputs = [table, starrocks].flatMap((bundle) => {
  const [output] = Object.values(bundle.metafile.outputs); // only what is in it can change the result
  return Object.entries(output.inputs).flatMap(([file, { bytesInOutput }]) => (bytesInOutput > 0 && !file.endsWith("entry.ts") && !file.includes("node_modules") ? [file] : []));
});
const sources = [...new Set([...inputs.map((file) => path.relative(root, path.resolve(file))), path.relative(root, import.meta.filename)])].sort();
const hash = createHash("sha256");
for (const file of sources) hash.update(await readFile(path.join(root, file)));
await writeFile(path.join(root, "apps/desktop-viva/structure_rules.json"), `${JSON.stringify({ sha256: hash.digest("hex"), sources, databases: rules })}\n`);
console.log(Object.keys(rules).join(" "));
