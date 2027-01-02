// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import zh from "@/i18n/locales/zh-CN";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog from "../ConnectionDialog.vue";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listenAgentInstallProgress: async () => () => {},
  connectionParameters: async () => ({ available: true, parameters: [] }),
}));

function mountDialog(db_type: ConnectionConfig["db_type"], urlParams = "keytab=%2Ftmp%2Fhive.keytab;krb5Conf=%2Fetc%2Fkrb5.conf;principal=hive/argo@EXAMPLE.COM") {
  const editConfig: ConnectionConfig = {
    id: "hive-test",
    name: "Hive",
    db_type,
    driver_profile: db_type === "transwarp" ? "transwarp-inceptor" : db_type,
    connection_string: db_type === "jdbc" ? "jdbc:hive2://localhost/default" : undefined,
    host: "localhost",
    port: 10000,
    username: "hive",
    password: "",
    url_params: urlParams,
  };
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zh } }));
  app.mount(document.createElement("div"));
  return app;
}

function button(label: string) {
  return Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === label)!;
}

it("shows the saved Kerberos principal in the ArgoDB authentication form", async () => {
  const app = mountDialog("argo");
  try {
    await nextTick();
    expect(button("Kerberos").getAttribute("aria-pressed")).toBe("true");
    expect(Array.from(document.querySelectorAll("input"), (input) => input.value)).toContain("hive/argo@EXAMPLE.COM");
  } finally {
    app.unmount();
  }
});

const sensitiveSuffixes = ["?hive.exec.dynamic.partition=true#SourceTable=events;token=private", "?%74oken=private#SourceTable=events", "?hive.exec.dynamic.partition=true#SourceTable=events;hive.%74oken=private"];

it.each(sensitiveSuffixes)("keeps the Hive sections and protects sensitive raw values after a session edit for %s", async (suffix) => {
  const app = mountDialog("hive", "transportMode=http;httpPath=gateway" + suffix);
  try {
    await nextTick();
    const open = document.querySelector<HTMLButtonElement>("#connection-parameters-open")!;
    open.click();
    await nextTick();
    button("httpPath").click();
    await nextTick();
    const input = document.querySelector<HTMLInputElement>("#connection-parameter-value")!;
    expect(input.value).toBe("gateway");
    input.value = "new";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    button("应用").click();
    await nextTick();
    open.click();
    await nextTick();
    button("原始文本").click();
    await nextTick();
    expect(document.querySelector("#connection-parameter-raw")).toBeNull();
    button("显示原始文本").click();
    await nextTick();
    expect(document.querySelector<HTMLTextAreaElement>("#connection-parameter-raw")!.value).toBe("transportMode=http;httpPath=new" + suffix);
  } finally {
    app.unmount();
  }
});

it.each(["jdbc", "hive", "transwarp"] as const)("renders separate rows and validates the table and raw draft for %s", async (type) => {
  const app = mountDialog(type);
  try {
    await nextTick();
    document.querySelector<HTMLButtonElement>("#connection-parameters-open")!.click();
    await nextTick();
    expect(Array.from(document.querySelectorAll("tbody tr td:first-child button"), (el) => el.textContent)).toEqual(["keytab", "krb5Conf", "principal"]);
    const input = document.querySelector<HTMLInputElement>("#connection-parameter-value")!;
    input.value = "/tmp/a;b.keytab";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(button("应用").disabled).toBe(type !== "hive");
    expect(document.body.textContent?.includes("当前 JDBC 驱动会截断")).toBe(type !== "hive");
    button("原始文本").click();
    await nextTick();
    const raw = document.querySelector<HTMLTextAreaElement>("#connection-parameter-raw")!;
    expect(raw.value).toContain("a%3Bb.keytab");
    expect(button("应用").disabled).toBe(type !== "hive");
    raw.value = raw.value.replace("a%3Bb", "a%3bb");
    raw.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(button("应用").disabled).toBe(type !== "hive");
    raw.value = raw.value.replace("a%3bb", "ab");
    raw.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(button("应用").disabled).toBe(false);
  } finally {
    app.unmount();
  }
});

it("requires an explicit Impala LDAP choice for AuthMech=3 and preserves unrelated session sections", async () => {
  const app = mountDialog("impala", "AuthMech=3;transportMode=http?timezone=UTC#day=1");
  try {
    await nextTick();
    expect(button("LDAP")?.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.textContent).toContain("AuthMech=3");
    button("LDAP").click();
    await nextTick();
    expect(button("LDAP").getAttribute("aria-pressed")).toBe("true");
    expect(button("无").getAttribute("aria-pressed")).toBe("false");
    document.querySelector<HTMLButtonElement>("#connection-parameters-open")!.click();
    await nextTick();
    button("原始文本").click();
    await nextTick();
    expect(document.querySelector<HTMLTextAreaElement>("#connection-parameter-raw")!.value).toBe("AuthMech=3;transportMode=http;auth=LDAP?timezone=UTC#day=1");
  } finally {
    app.unmount();
  }
});

it.each([
  ["LDAP", "auth=NOSASL;AUTH=ldap"],
  ["Kerberos", "auth=LDAP;auth=kerberos;principal=impala/_HOST@EXAMPLE.COM"],
] as const)("clears all Impala authentication entries when switching from %s to no authentication", async (mode, auth) => {
  const suffix = "httpPath=gateway?timezone=UTC#day=1";
  const app = mountDialog("impala", auth + ";" + suffix);
  try {
    await nextTick();
    expect(button(mode)?.getAttribute("aria-pressed")).toBe("true");
    button("无").click();
    await nextTick();
    expect(button("LDAP").getAttribute("aria-pressed")).toBe("false");
    document.querySelector<HTMLButtonElement>("#connection-parameters-open")!.click();
    await nextTick();
    button("原始文本").click();
    await nextTick();
    expect(document.querySelector<HTMLTextAreaElement>("#connection-parameter-raw")!.value).toBe(suffix);
  } finally {
    app.unmount();
  }
});
