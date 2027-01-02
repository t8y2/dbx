// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import JdbcUrlBuilder from "../JdbcUrlBuilder.vue";

async function mountBuilder() {
  const apply = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp({ render: () => h(JdbcUrlBuilder, { onApply: apply }) });
  app.use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  host.querySelector("summary")!.click();
  await nextTick();
  const set = async (field: string, value: string) => {
    const element = host.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${field}"]`)!;
    element.value = value;
    element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    await nextTick();
  };
  const button = host.querySelector("button")!;
  return { apply, host, set, button };
}

it.each([
  ["postgres", "jdbc:postgresql://db.test:5432/inventory"],
  ["mysql", "jdbc:mysql://db.test:3306/inventory"],
  ["mariadb", "jdbc:mariadb://db.test:3306/inventory"],
  ["sqlserver", "jdbc:sqlserver://db.test:1433;databaseName=inventory"],
  ["oracle", "jdbc:oracle:thin:@//db.test:1521/inventory"],
])("previews the %s JDBC URL without changing the parent draft until confirmation", async (kind, expected) => {
  const { apply, host, set, button } = await mountBuilder();
  await set("profile", kind);
  await set("host", "db.test");
  await set("database", "inventory");
  expect(host.querySelector("output")?.textContent).toBe(expected);
  expect(apply).not.toHaveBeenCalled();
  button.click();
  expect(apply).toHaveBeenCalledWith(expected);
});

it("rejects credentials and URL fragments in a host and respects an explicit port for IPv6", async () => {
  const { apply, set, button } = await mountBuilder();
  await set("database", "report");
  for (const host of ["", "user@db", "db:123", "db/sales", "db;user=test", "db?password=test"]) {
    await set("host", host);
    expect(button.disabled).toBe(true);
  }
  await set("host", "::1");
  for (const port of ["0", "1.5", "65536"]) {
    await set("port", port);
    expect(button.disabled).toBe(true);
  }
  await set("port", "5440");
  button.click();
  expect(apply).toHaveBeenCalledWith("jdbc:postgresql://[::1]:5440/report");
});
