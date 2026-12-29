// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp } from "vue";
import { createI18n } from "vue-i18n";
import { groupDiffObjects } from "@/lib/schema/schemaDiff";
import { schemaDiffSessionObjects } from "@/composables/useSchemaDiffSession";
import SchemaDiffObjectTree from "../SchemaDiffObjectTree.vue";

it("allows inspecting a GaussDB sequence change without enabling its row or group checkbox", () => {
  const objects = schemaDiffSessionObjects({ diffs: [], syncSql: "", sequenceDiffs: [{ type: "modified", name: "events_id_seq" }] }, undefined, "gaussdb");
  const onSelectObject = vi.fn();
  const onToggleObjectSelection = vi.fn();
  const app = createApp(SchemaDiffObjectTree, { groups: groupDiffObjects(objects), onSelectObject, onToggleObjectSelection });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const root = document.createElement("div");
  app.mount(root);
  try {
    const group = root.querySelector("button input[type=checkbox]") as HTMLInputElement;
    const item = root.querySelector("div > input[type=checkbox]") as HTMLInputElement;
    expect(group.disabled).toBe(true);
    expect(item.disabled).toBe(true);
    expect(item.checked).toBe(false);
    expect(root.textContent).toContain("diff.noDeployScript");
    item.parentElement!.click();
    expect(onSelectObject).toHaveBeenCalledWith(expect.objectContaining({ name: "events_id_seq" }));
    expect(onToggleObjectSelection).not.toHaveBeenCalled();
  } finally {
    app.unmount();
  }
});
