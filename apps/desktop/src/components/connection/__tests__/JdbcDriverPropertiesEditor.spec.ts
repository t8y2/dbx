// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it } from "vitest";
import i18n from "@/i18n";
import type { JdbcDriverPropertyRow } from "@/lib/connection/jdbcDriverProperties";
import JdbcDriverPropertiesEditor from "../JdbcDriverPropertiesEditor.vue";

it("adds, edits, masks secret keys, warns on duplicates, and removes driver property rows", async () => {
  const rows = ref<JdbcDriverPropertyRow[]>([]);
  const host = document.createElement("div");
  document.body.append(host);
  i18n.global.locale.value = "en";

  const app = createApp({
    render: () =>
      h(JdbcDriverPropertiesEditor, {
        modelValue: rows.value,
        "onUpdate:modelValue": (next: JdbcDriverPropertyRow[]) => {
          rows.value = next;
        },
      }),
  }).use(i18n);
  app.mount(host);

  try {
    expect(host.querySelectorAll("[data-jdbc-driver-property-row]").length).toBe(0);

    const addButton = host.querySelector<HTMLButtonElement>("[data-jdbc-driver-property-add]")!;
    addButton.click();
    await nextTick();
    addButton.click();
    await nextTick();

    expect(host.querySelectorAll("[data-jdbc-driver-property-row]").length).toBe(2);

    const keyInputs = () => [...host.querySelectorAll<HTMLInputElement>("[data-jdbc-driver-property-key]")];
    const valueInputs = () => [...host.querySelectorAll<HTMLInputElement>("[data-jdbc-driver-property-value]")];

    keyInputs()[0].value = "cipherPath";
    keyInputs()[0].dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    valueInputs()[0].value = "/opt/sm/certs";
    valueInputs()[0].dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    // Secret-like key switches value input to a password-masked field.
    keyInputs()[1].value = "keyStorePassword";
    keyInputs()[1].dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(valueInputs()[1].type).toBe("password");
    valueInputs()[1].value = "sm4-secret";
    valueInputs()[1].dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    expect(rows.value.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: "cipherPath", value: "/opt/sm/certs" },
      { key: "keyStorePassword", value: "sm4-secret" },
    ]);

    // Duplicate key triggers warning.
    addButton.click();
    await nextTick();
    keyInputs()[2].value = " cipherPath ";
    keyInputs()[2].dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(host.querySelector("[data-jdbc-driver-property-duplicate-warning]")).toBeTruthy();

    // Removing the duplicate row clears the warning.
    const removeButtons = [...host.querySelectorAll<HTMLButtonElement>("[data-jdbc-driver-property-remove]")];
    removeButtons[2].click();
    await nextTick();
    expect(host.querySelectorAll("[data-jdbc-driver-property-row]").length).toBe(2);
    expect(host.querySelector("[data-jdbc-driver-property-duplicate-warning]")).toBeNull();
  } finally {
    app.unmount();
    host.remove();
  }
});
