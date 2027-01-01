// @vitest-environment happy-dom
import { createApp, h, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import type { ConnectionParameterContext } from "@/lib/connection/connectionParameterCatalog";
import ConnectionParametersDialog from "./ConnectionParametersDialog.vue";

let app: App | undefined;

function button(label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")).find((element) => element.textContent?.trim() === label);
}

function mount(modelValue: string, initialParameter: string, context: ConnectionParameterContext = { db_type: "mysql" }) {
  const open = ref(true);
  const applied = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(ConnectionParametersDialog, { open: open.value, "onUpdate:open": (value: boolean) => (open.value = value), modelValue, initialParameter, context, onApply: applied }),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  return { open, applied };
}

function selectedParameter() {
  return document.querySelector("[role='region'][aria-label='Selected parameter'] h3")?.textContent;
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

it("selects a configured charset row and cancels without applying", async () => {
  const { open, applied } = mount("charset=utf8mb4&time_zone=UTC", "charset");
  await vi.waitFor(() => expect(selectedParameter()).toBe("charset"));
  button("Cancel")!.click();
  expect(open.value).toBe(false);
  expect(applied).not.toHaveBeenCalled();
});

it("selects the default charset row when no override is configured", async () => {
  const { open, applied } = mount("time_zone=UTC", "charset");
  await vi.waitFor(() => expect(selectedParameter()).toBe("charset"));
  expect(button("Use default")).toBeUndefined();
  button("Apply")!.click();
  expect(applied).toHaveBeenCalledWith("time_zone=UTC");
  expect(open.value).toBe(false);
});

it("falls back to the first row when the requested parameter is unavailable", async () => {
  mount("time_zone=UTC", "missing");
  await vi.waitFor(() => expect(selectedParameter()).toBe("time_zone"));
});

it.each(["mysql", " MySQL ", "   "])("enables Init Script for native MySQL with profile %j", async (driver_profile) => {
  mount("", "", { db_type: "mysql", driver_profile });
  await vi.waitFor(() => expect(button("Init Script")?.disabled).toBe(false));
});

it.each([
  { db_type: "mysql", driver_profile: " MariaDB " },
  { db_type: "mysql", driver_profile: "tidb" },
  { db_type: "mysql", driver_profile: "dolt" },
  { db_type: "mysql", driver_profile: "doris" },
  { db_type: "mysql", connection_string: "jdbc:mysql:mock" },
  { db_type: "postgres" },
  { db_type: "jdbc", driver_profile: "mysql" },
])("hides Init Script for %j", async (context) => {
  mount("", "", context);
  await vi.waitFor(() => expect(button("Apply")).toBeTruthy());
  expect(button("Init Script")).toBeUndefined();
});

it("applies MySQL startup statements as ordinary connection parameters without changing unrelated options", async () => {
  const { applied } = mount("loc=Asia%2FShanghai&useSSL=false", "");
  await vi.waitFor(() => expect(button("Init Script")).toBeTruthy());
  button("Init Script")!.click();
  await vi.waitFor(() => expect(document.querySelector("#mysql-session-setup")).toBeTruthy());
  const input = document.querySelector<HTMLTextAreaElement>("#mysql-session-setup")!;
  input.value = "SET NAMES 'utf8mb4';\nSET time_zone = '+8:00';\nSET @batch = 9007199254740993;";
  input.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(button("Apply")!.disabled).toBe(false));
  button("Apply")!.click();
  expect(applied).toHaveBeenCalledWith("loc=Asia%2FShanghai&useSSL=false&charset=utf8mb4&time_zone=%2B08%3A00&sessionVariables=%40batch%3D9007199254740993");
});

it("blocks partial conversion and permits cancelling the entire setup", async () => {
  const { applied } = mount("time_zone=%2B08%3A00", "");
  await vi.waitFor(() => expect(button("Init Script")).toBeTruthy());
  button("Init Script")!.click();
  await vi.waitFor(() => expect(document.querySelector("#mysql-session-setup")).toBeTruthy());
  const input = document.querySelector<HTMLTextAreaElement>("#mysql-session-setup")!;
  expect(input.value).toBe("SET time_zone = '+08:00';");
  input.value += "\nSET GLOBAL time_zone = 'SYSTEM';";
  input.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(button("Apply")!.disabled).toBe(true));
  button("Cancel")!.click();
  expect(applied).not.toHaveBeenCalled();
});
