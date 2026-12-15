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

async function mount(mode: "group" | "range") {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(TablePhysicalOptionsEditor, {
        config: PAIMON_PHYSICAL_OPTIONS,
        columns: [{ id: "id", name: "id", dataType: "INT" }],
        modelValue: { ...emptyTablePhysicalOptions(), partitionMode: mode, partitionColumnIds: ["id"], partitionGroups: "small=1,2", partitionRanges: [{ name: "small", lower: "0", upper: "10" }] },
      }),
  });
  apps.push(app);
  app.mount(host);
  await nextTick();
  return host;
}

describe("Paimon persisted partition rules", () => {
  it.each([
    ["group", "partitionGroupWriteHint", " IN ("],
    ["range", "partitionRangeWriteHint", ">= 0"],
  ] as const)("allows configuring %s rules when creating tables", async (mode, hint, expression) => {
    const host = await mount(mode);
    expect(host.querySelector('[role="note"]')?.textContent).toContain("structureEditor." + hint);
    expect(host.textContent).toContain("starrocksLayout.addPartition");
    expect(host.textContent).toContain(expression);
  });
});
