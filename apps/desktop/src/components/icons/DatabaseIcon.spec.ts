// @vitest-environment happy-dom

import { createApp, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import DatabaseIcon from "./DatabaseIcon.vue";

vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark }) }));
const isDark = ref(false);

describe("DatabaseIcon", () => {
  afterEach(() => {
    isDark.value = false;
    document.body.innerHTML = "";
  });

  it.each(["mysql", "valkey", "redis"])("仅在深色侧栏为指定类型切换图标：%s", async (dbType) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType, sidebar: true });
    app.mount(container);
    const icon = container.querySelector("img");

    expect(icon?.getAttribute("src")).toBe(`/icons/database/${dbType}.svg`);
    isDark.value = true;
    await nextTick();
    const suffix = dbType === "redis" ? "" : "-dark";
    expect(icon?.getAttribute("src")).toBe(`/icons/database/${dbType}${suffix}.svg`);
    isDark.value = false;
    await nextTick();
    expect(icon?.getAttribute("src")).toBe(`/icons/database/${dbType}.svg`);
    app.unmount();
  });

  it.each(["mysql", "valkey"])("深色主题下侧栏外保留原版图标：%s", (dbType) => {
    isDark.value = true;
    const container = document.createElement("div");
    const app = createApp(DatabaseIcon, { dbType });
    app.mount(container);

    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/icons/database/${dbType}.svg`);
    app.unmount();
  });

  it("uses the OceanBase asset for Oracle mode", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType: "oceanbase-oracle" });
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")?.getAttribute("src")).toBe("/icons/database/oceanbase.svg");
    app.unmount();
  });

  it("uses the Apache Phoenix asset for the Phoenix JDBC profile", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType: "phoenix" });
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")?.getAttribute("src")).toBe("/icons/database/phoenix.svg");
    app.unmount();
  });

  it("uses the Apache Impala asset instead of the Hive asset", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType: "impala" });
    app.mount(container);
    await nextTick();

    const icon = container.querySelector("img");
    expect(icon?.getAttribute("src")).toBe("/icons/database/impala.svg");
    expect(icon?.classList.contains("database-logo-impala")).toBe(true);
    app.unmount();
  });

  it("uses the Apache Kyuubi asset instead of the Hive asset", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType: "kyuubi" });
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")?.getAttribute("src")).toBe("/icons/database/kyuubi.png");
    app.unmount();
  });

  it.each(["transwarp", "transwarp-inceptor"])("uses the Inceptor asset for %s", async (dbType) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType });
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")?.getAttribute("src")).toBe("/icons/database/transwarp-inceptor.png");
    app.unmount();
  });

  it("uses the Meilisearch asset", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon, { dbType: "meilisearch" });
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")?.getAttribute("src")).toBe("/icons/database/meilisearch.svg");
    app.unmount();
  });

  it("falls back to the generic icon when the database type is missing", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(DatabaseIcon);
    app.mount(container);
    await nextTick();

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    app.unmount();
  });
});
