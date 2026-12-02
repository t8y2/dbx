// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import TablePhysicalOptionsEditor from "@/components/structure/TablePhysicalOptionsEditor.vue";
import { emptyTablePhysicalOptions, PAIMON_PHYSICAL_OPTIONS } from "@/lib/table/tablePhysicalOptions";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const apps: App[] = [];
afterEach(() => {
  apps.splice(0).forEach((app) => app.unmount());
  document.body.innerHTML = "";
});

async function mount(mode: "group" | "range", copyWriteExpressions = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(TablePhysicalOptionsEditor, {
        config: PAIMON_PHYSICAL_OPTIONS,
        columns: [{ id: "id", name: "id", dataType: "INT" }],
        modelValue: { ...emptyTablePhysicalOptions(), partitionMode: mode, partitionColumnIds: ["id"], partitionGroups: "small=1,2", partitionRanges: [{ name: "small", lower: "0", upper: "10" }] },
        copyWriteExpressions,
      }),
  });
  apps.push(app);
  app.mount(host);
  await nextTick();
  return host;
}

describe("Paimon manually maintained partitions", () => {
  it.each(["group", "range"] as const)("does not advertise unsaved %s rules during creation", async (mode) => {
    const host = await mount(mode);
    expect(host.querySelector('[role="note"]')?.textContent).toContain("structureEditor.partitionManualHint");
    expect(host.textContent).not.toContain("CASE");
    expect(host.textContent).not.toContain("starrocksLayout.addPartition");
    expect(host.textContent).not.toContain("structureEditor.partitionGenerate");
  });
  it.each(["group", "range"] as const)("keeps %s expressions for a one-time layout copy", async (mode) => {
    const host = await mount(mode, true);
    expect(host.querySelector('[role="note"]')?.textContent).toContain("structureEditor.partitionManualCopyHint");
    expect(host.textContent).toContain("CASE");
    expect(host.textContent).toContain("starrocksLayout.addPartition");
  });
});
