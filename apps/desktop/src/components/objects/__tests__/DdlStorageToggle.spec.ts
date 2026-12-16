// @vitest-environment happy-dom

import { createApp, h, nextTick, type App } from "vue";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
import DdlStorageToggle from "../DdlStorageToggle.vue";
import type { DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

const baseline: DdlTextPreferences = { compactDdlSql: true, includeDdlStorage: false, separateDdlIndexes: false, includeDdlSchema: true };

function mountToggle(props: Record<string, unknown>) {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({ render: () => h(DdlStorageToggle, props) });
  app.mount(container);
  apps.push(app);
  return container;
}

function switchOf(container: HTMLElement, option: keyof DdlTextPreferences): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[id$="-${option}"]`);
  expect(button).not.toBeNull();
  return button!;
}

it("reports a toggle as a new set of switches and leaves the ones it was handed untouched", async () => {
  const preferences = { ...baseline };
  const updates: DdlTextPreferences[] = [];
  const container = mountToggle({ databaseType: "oracle", preferences, "onUpdate:preferences": (next: DdlTextPreferences) => updates.push(next) });
  expect(switchOf(container, "includeDdlStorage").getAttribute("aria-checked")).toBe("false");
  expect(switchOf(container, "includeDdlSchema").getAttribute("aria-checked")).toBe("true");
  switchOf(container, "includeDdlStorage").click();
  await nextTick();
  expect(updates).toEqual([{ compactDdlSql: true, includeDdlStorage: true, separateDdlIndexes: false, includeDdlSchema: true }]);
  expect(preferences.includeDdlStorage).toBe(false);
});

it("shows whatever the surface handed in instead of reading the editor settings", () => {
  const container = mountToggle({ databaseType: "oceanbase-oracle", preferences: { compactDdlSql: false, includeDdlStorage: true, separateDdlIndexes: true, includeDdlSchema: false } });
  expect(switchOf(container, "includeDdlStorage").getAttribute("aria-checked")).toBe("true");
  expect(switchOf(container, "separateDdlIndexes").getAttribute("aria-checked")).toBe("true");
  expect(switchOf(container, "compactDdlSql").getAttribute("aria-checked")).toBe("false");
  expect(switchOf(container, "includeDdlSchema").getAttribute("aria-checked")).toBe("false");
});

it("shows only the schema switch for non-Oracle schema-aware engines like PostgreSQL and Dameng", async () => {
  for (const databaseType of ["postgres", "dameng"] as const) {
    const updates: DdlTextPreferences[] = [];
    const container = mountToggle({ databaseType, preferences: baseline, "onUpdate:preferences": (next: DdlTextPreferences) => updates.push(next) });
    expect(container.querySelectorAll("button")).toHaveLength(1);
    const schemaSwitch = switchOf(container, "includeDdlSchema");
    expect(schemaSwitch.getAttribute("aria-checked")).toBe("true");
    schemaSwitch.click();
    await nextTick();
    expect(updates).toEqual([{ ...baseline, includeDdlSchema: false }]);
  }
});

it("hides the schema switch when showSchemaToggle is false", () => {
  const oracle = mountToggle({ databaseType: "oracle", preferences: baseline, showSchemaToggle: false });
  expect(oracle.querySelector('button[id$="-includeDdlSchema"]')).toBeNull();
  expect(oracle.querySelectorAll("button")).toHaveLength(3);

  const postgres = mountToggle({ databaseType: "postgres", preferences: baseline, showSchemaToggle: false });
  expect(postgres.querySelector("button")).toBeNull();
});

it("renders nothing where neither storage nor schema preferences apply", () => {
  for (const databaseType of ["sqlite", "mysql", "sqlserver"] as const) {
    const container = mountToggle({ databaseType, preferences: baseline });
    expect(container.querySelector("button")).toBeNull();
  }
});

it("keeps every switch disabled while the surface is busy", () => {
  const container = mountToggle({ databaseType: "oracle", disabled: true, preferences: baseline });
  for (const option of ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes", "includeDdlSchema"] as const) {
    expect(switchOf(container, option).disabled).toBe(true);
  }
});
