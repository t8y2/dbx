// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, nextTick } from "vue";
import { MYSQL_SCHEMA_DIFF_OPTIONS, buildDefaultOptionsFromTree } from "@/lib/schema/schemaDiffOptions";
import Panel from "./SchemaDiffOptionsPanel.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("keeps keyboard help independent of selection and the pending options transaction", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const save = vi.fn();
  const app = createApp(Panel, { optionTree: MYSQL_SCHEMA_DIFF_OPTIONS, options: buildDefaultOptionsFromTree(MYSQL_SCHEMA_DIFF_OPTIONS), "onUpdate:options": save });
  app.mount(host);
  try {
    const states = () => Array.from(host.querySelectorAll('[role="checkbox"]'), (el) => el.getAttribute("aria-checked"));
    const before = states();
    expect(before.length).toBeGreaterThan(10);
    expect(host.querySelectorAll('[aria-label="schemaDiff.options.dialectHelp"]')).toHaveLength(2);
    for (const section of ["objectScope", "tableStructure", "behavior", "renameThreshold", "compatibilityThreshold", "dialect", "batchPatterns"]) {
      const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="schemaDiff.options.${section}Help"]`)!;
      trigger.focus();
      trigger.click();
      await nextTick();
      expect(states()).toEqual(before);
      expect(save).not.toHaveBeenCalled();
    }
  } finally {
    app.unmount();
    host.remove();
  }
});
