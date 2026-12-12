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

const baseline: DdlTextPreferences = { compactDdlSql: true, includeDdlStorage: false, separateDdlIndexes: false };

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
  switchOf(container, "includeDdlStorage").click();
  await nextTick();
  expect(updates).toEqual([{ compactDdlSql: true, includeDdlStorage: true, separateDdlIndexes: false }]);
  expect(preferences.includeDdlStorage).toBe(false);
});

it("shows whatever the surface handed in instead of reading the editor settings", () => {
  const container = mountToggle({ databaseType: "oceanbase-oracle", preferences: { compactDdlSql: false, includeDdlStorage: true, separateDdlIndexes: true } });
  expect(switchOf(container, "includeDdlStorage").getAttribute("aria-checked")).toBe("true");
  expect(switchOf(container, "separateDdlIndexes").getAttribute("aria-checked")).toBe("true");
  expect(switchOf(container, "compactDdlSql").getAttribute("aria-checked")).toBe("false");
});

it("renders nothing where the storage preference does not apply", () => {
  const container = mountToggle({ databaseType: "sqlite", preferences: baseline });
  expect(container.querySelector("button")).toBeNull();
});

it("keeps every switch disabled while the surface is busy", () => {
  const container = mountToggle({ databaseType: "oracle", disabled: true, preferences: baseline });
  for (const option of ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes"] as const) {
    expect(switchOf(container, option).disabled).toBe(true);
  }
});
