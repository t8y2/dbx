// @vitest-environment happy-dom
import { test, expect, vi } from "vitest";
import { createApp, nextTick } from "vue";
import OracleDialog from "@/components/objects/OracleDatabaseLinksDialog.vue";
const preview = vi.hoisted(() => vi.fn((_request: { sql: string }) => undefined));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (x: string) => x }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => ({ db_type: "oracle" }),
    listOracleDatabaseLinks: async () => [
      { name: "EXAMPLE", owner: "DEMO", host: "demo", username: "DEMO", created: "2026-12-31 12:00:00" },
      { name: "QUOTED", owner: "PUBLIC", host: "demo", username: "MixedCase" },
    ],
  }),
}));
vi.mock("@/lib/backend/api", () => ({ executeQuery: async () => ({ rows: [["DEMO"]] }) }));
vi.mock("@/lib/database/jdbcDialect", () => ({ effectiveDatabaseTypeForConnection: () => "oracle" }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({
  executeWithProductionSqlGuard: preview,
}));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", async () => {
  const { h, defineComponent } = await import("vue");
  return {
    Input: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup(p, { emit }) {
        return () => h("input", { value: p.modelValue, onInput: (e: Event) => emit("update:modelValue", (e.target as HTMLInputElement).value) });
      },
    }),
  };
});
vi.mock("@/components/ui/dialog", () => ({
  Dialog: { emits: ["update:open"], template: `<div><button data-close @click="$emit('update:open',false)"></button><slot /></div>` },
  DialogContent: { props: ["showCloseButton"], emits: ["interact-outside", "escape-key-down"], template: `<section :data-closable="showCloseButton" @keydown="$emit('escape-key-down',$event)" @pointerdown="$emit('interact-outside',$event)"><slot /></section>` },
  DialogHeader: "div",
  DialogTitle: "div",
}));
test.each([
  [0, "DEMO", '"DEMO"'],
  [1, '"MixedCase"', '"MixedCase"'],
] as const)("#18278 keeps drafts until cancel and preserves the Oracle username when copying row %i", async (row, user, quoted) => {
  preview.mockClear();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const close = vi.fn();
  const app = createApp(OracleDialog, { "onUpdate:open": close, open: true, connectionId: "mock", database: "test" });
  try {
    app.mount(el);
    await vi.waitFor(() => expect(el.querySelector("tbody tr")).toBeTruthy());
    await nextTick();
    const open = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "databaseLinks.create")!.click();
    open();
    await nextTick();
    const field = el.querySelector("form input") as HTMLInputElement;
    field.value = "sample_link";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(field.value).toBe("sample_link");
    const content = el.querySelector("section")!;
    const dismiss = () => el.querySelector<HTMLButtonElement>("[data-close]")!.click();
    expect(content.dataset.closable).toBe("false");
    for (const type of ["keydown", "pointerdown"]) expect(content.dispatchEvent(new Event(type, { cancelable: true }))).toBe(false);
    dismiss();
    expect(close).not.toHaveBeenCalled();
    el.querySelector<HTMLElement>("tbody tr")!.click();
    await nextTick();
    expect(el.querySelector("form input")).toBe(field);
    expect(field.value).toBe("sample_link");
    open();
    await nextTick();
    expect(field.value).toBe("sample_link");
    el.querySelector<HTMLButtonElement>("form button[type=button]")!.click();
    await nextTick();
    expect(content.dataset.closable).toBe("true");
    for (const type of ["keydown", "pointerdown"]) expect(content.dispatchEvent(new Event(type, { cancelable: true }))).toBe(true);
    dismiss();
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
    const selected = el.querySelectorAll<HTMLElement>("tbody tr")[row];
    selected.click();
    await nextTick();
    expect(selected.getAttribute("aria-selected")).toBe("true");
    Array.from(el.querySelectorAll("button"))
      .find((b) => b.textContent === "databaseLinks.copyLink")!
      .click();
    await nextTick();
    const fields = Array.from(el.querySelectorAll<HTMLInputElement>("form input"));
    expect(fields.map((i) => (i.type === "checkbox" ? i.checked : i.value))).toEqual(["", user, "demo", false, ""]);
    fields[0].value = "SAMPLE_LINK";
    fields[4].value = "example";
    for (const field of [fields[0], fields[4]]) field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: `CREATE DATABASE LINK SAMPLE_LINK CONNECT TO ${quoted} IDENTIFIED BY "example" USING 'demo'` }));
    expect(fields[4].value).toBe("example");
  } finally {
    app.unmount();
    el.remove();
  }
});

test.each([
  ["copyLink", "duplicate database link name"],
  ["alter", "ORA-01031"],
])("keeps a failed %s error in the form until cancel", async (action, reason) => {
  const el = document.createElement("div");
  const app = createApp(OracleDialog, { open: true, connectionId: "mock", database: "test" });
  try {
    app.mount(el);
    await vi.waitFor(() => expect(el.querySelector("tbody tr")).toBeTruthy());
    const row = el.querySelector<HTMLElement>("tbody tr")!;
    expect(row.textContent).toContain("2026-12-31 12:00:00");
    row.click();
    await nextTick();
    const click = (key: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === key)!.click();
    click(`databaseLinks.${action}`);
    await nextTick();
    for (const field of el.querySelectorAll<HTMLInputElement>("form input")) {
      if (field.type === "password") field.value = "example";
      else if (!field.value) field.value = "EXAMPLE";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    preview.mockRejectedValueOnce(new Error(reason));
    el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el.querySelector("form [role=alert]")?.textContent).toContain(reason));
    click("common.cancel");
    await nextTick();
    expect(el.querySelector("form")).toBeNull();
    expect(el.querySelector("[role=alert]")).toBeNull();
  } finally {
    app.unmount();
  }
});
