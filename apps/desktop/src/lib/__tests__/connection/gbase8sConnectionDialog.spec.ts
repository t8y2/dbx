import { readFileSync } from "node:fs";
import { parse } from "vue/compiler-sfc";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { gbaseProfileFromConfig } from "@/lib/connection/gbaseProfiles";

let selectedProfileScript: string;

// Prepare the shared production-function harness once, outside the individual cases.
beforeAll(() => {
  const dialogSource = readFileSync(new URL("../../../components/connection/ConnectionDialog.vue", import.meta.url), "utf8");
  const parsedDialog = parse(dialogSource, { filename: "ConnectionDialog.vue" });
  const script = parsedDialog.descriptor.scriptSetup;
  expect(parsedDialog.errors).toEqual([]);
  expect(script).toBeDefined();
  const source = ts.createSourceFile("ConnectionDialog.vue.ts", script!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === "selectedProfile");
  expect(declaration).toBeDefined();
  selectedProfileScript = ts.transpileModule(declaration!.getText(), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}, 60_000);

function selectedProfileHarness(selectedTypeValue: string, driverProfile: string) {
  // The merged dialog checks plugin providers before the profile table; the
  // plugin branch is stubbed out so this harness pins the GBase profile path.
  const selectedProfile = new Function("driverProfiles", "selectedType", "form", "parsePluginConnectionProviderOptionValue", "selectedPluginProvider", "gbaseProfileFromConfig", `${selectedProfileScript}\nreturn selectedProfile;`)(
    {
      mysql: { label: "MySQL" },
      gbase: { label: "南大通用 GBase 8a" },
      gbase8a: { label: "南大通用 GBase 8a" },
      gbase8s: { label: "南大通用 GBase 8s" },
      gbase8c: { label: "南大通用 GBase 8c" },
    },
    { value: selectedTypeValue },
    { value: { db_type: driverProfile === "gbase8c" ? "gbase8c" : driverProfile === "gbase8s" ? "gbase8s" : "gbase", driver_profile: driverProfile } },
    () => null,
    { value: null },
    gbaseProfileFromConfig,
  ) as () => { label: string };
  return selectedProfile();
}

describe("GBase 8s connection dialog", () => {
  it.each([
    ["gbase8a", "南大通用 GBase 8a"],
    ["gbase8s", "南大通用 GBase 8s"],
    ["gbase8c", "南大通用 GBase 8c"],
  ])("shows the active %s profile in the merged GBase type field", (profile, label) => {
    expect(selectedProfileHarness("gbase", profile).label).toBe(label);
  });

  it("keeps non-GBase type labels based on the selected picker type", () => {
    expect(selectedProfileHarness("mysql", "gbase8s").label).toBe("MySQL");
  });
});
