// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";

const select = vi.hoisted(() => ({ choose: (_value: unknown) => {}, value: "" }));
vi.mock("@/components/ui/select", async () => {
  const { h: render } = await import("vue");
  const slot = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  return {
    Select: {
      props: ["modelValue"],
      emits: ["update:modelValue"],
      render(this: any) {
        select.value = this.modelValue;
        select.choose = (value) => this.$emit("update:modelValue", value);
        return render("div", this.$slots.default());
      },
    },
    SelectTrigger: { render: (instance: any) => render("button", instance.$slots.default()) },
    SelectValue: slot,
    SelectContent: () => null,
    SelectItem: slot,
  };
});

import SqlServerSelect from "../SqlServerSelect.vue";

it("supports empty and numeric values and passes the id to the trigger", async () => {
  const model = ref<string | number>("");
  const options = [
    { value: "", label: "None" },
    { value: 8, label: "Fourth" },
  ];
  const root = document.createElement("div");
  const app = createApp({ render: () => h(SqlServerSelect as any, { id: "week", modelValue: model.value, options, "onUpdate:modelValue": (value: string | number) => (model.value = value) }) });
  app.mount(root);
  expect(root.querySelector("#week")!.textContent).toBe("None");
  select.choose("1");
  await nextTick();
  expect(model.value).toBe(8);
  expect(root.querySelector("#week")!.textContent).toBe("Fourth");
  model.value = 99;
  await nextTick();
  expect(select.value).toBe("");
  app.unmount();
});
