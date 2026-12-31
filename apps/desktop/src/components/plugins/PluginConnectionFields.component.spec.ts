// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { buildPluginConnectionConfig } from "@/lib/plugins/frontendPlugin";
import type { PluginConnectionProviderContribution, PluginFormField, PluginFormFieldValue } from "@/types/database";
import PluginConnectionFields from "./PluginConnectionFields.vue";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/backend/api", () => ({ invokePlugin: vi.fn(), listLocalSshKeys: vi.fn() }));

const host: PluginFormField = { key: "address", label: "Host", type: "text", binding: "host" };
const port: PluginFormField = { key: "listener", label: "Port", type: "number", binding: "port", default: 8080 };
const scheme: PluginFormField = { key: "scheme", label: "Protocol", type: "select", options: ["HTTP", "HTTPS"].map((value) => ({ value, label: value })) };
const path: PluginFormField = { key: "context_path", label: "Path", type: "text", binding: "config" };
let app: App;

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  toast.mockClear();
});

function mount(fields: PluginFormField[] = [host, port, scheme, path], initial: Record<string, PluginFormFieldValue> = {}) {
  const provider: PluginConnectionProviderContribution = { type: "connection-provider", id: "test", database_type: "test", label: "Test", fields };
  const values = ref(initial);
  const update = vi.fn((next: Record<string, PluginFormFieldValue>) => (values.value = next));
  const root = document.body.appendChild(document.createElement("div"));
  app = createApp({ render: () => h(PluginConnectionFields, { contribution: provider, modelValue: values.value, "onUpdate:modelValue": update }) });
  app.mount(root);
  const input = root.querySelector<HTMLInputElement>("#test-address")!;
  const paste = (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { values, input, paste, update, config: () => buildPluginConnectionConfig("plugin", provider, values.value) };
}

it("splits a complete URL into declared fields in one edit and does not reapply it on blur", async () => {
  const { input, paste, update, values, config } = mount(undefined, { listener: 8080, unrelated: "keep" });
  expect(paste("https://xxx.cn/rjhy-xxl-job/rjhy-xxl-job/")).toBe(true);
  await nextTick();
  expect(input.value).toBe("xxx.cn");
  expect(values.value).toEqual({ address: "xxx.cn", listener: 443, scheme: "HTTPS", context_path: "/rjhy-xxl-job/rjhy-xxl-job", unrelated: "keep" });
  expect(config()).toMatchObject({ host: "xxx.cn", port: 443, external_config: { scheme: "HTTPS", context_path: "/rjhy-xxl-job/rjhy-xxl-job" } });
  values.value.listener = 8443;
  input.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(values.value.listener).toBe(8443);
  expect(update).toHaveBeenCalledTimes(1);
  expect(toast).not.toHaveBeenCalled();
});

it("splits a textarea URL only once on paste followed immediately by blur", async () => {
  const { paste, input, config, update } = mount([{ ...host, type: "textarea" }, port, scheme]);
  expect(paste("https://console.example:8443/admin")).toBe(true);
  input.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(input.value).toBe("console.example");
  expect(config()).toMatchObject({ host: "console.example", port: 8443, external_config: { scheme: "HTTPS" } });
  expect(update).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledOnce();
});

it("handles a manually entered IPv6 URL on blur and honors provider key and option spelling", async () => {
  const { input, values } = mount([host, port, { key: "endpoint_protocol", label: "Protocol", type: "text" }, { ...path, key: "base_path" }]);
  input.value = "HTTP://[2001:db8::1]:8443/a%20b///";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  input.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(values.value).toEqual({ address: "[2001:db8::1]", listener: 8443, endpoint_protocol: "http", base_path: "/a%20b" });
});

it("warns when a path cannot be represented without writing to hidden or secret fields", () => {
  const { values, paste } = mount([host, port, { ...path, visible_when: { field: "mode", one_of: ["advanced"] } }, { ...path, key: "base_path", binding: "secret" }], { context_path: "hidden", base_path: "private" });
  expect(paste("http://example.org/admin")).toBe(true);
  expect(values.value).toEqual({ address: "example.org", listener: 80, context_path: "hidden", base_path: "private" });
  expect(toast).toHaveBeenCalledTimes(1);
});

it("leaves ordinary hosts, malformed endpoints and non-HTTP input to the existing input behavior", () => {
  const { paste, update } = mount();
  for (const text of [
    "host",
    "host:8080",
    "[::1]",
    "::1",
    "ftp://test/a",
    "https://name:pass@host/",
    "https://@host",
    "https://host?",
    "https://host/#",
    "http://host:0",
    "http://host:",
    "http://host:65536",
    "http:///bad",
    "https://[::1]:",
    "http://bad host/a",
    "http://host\\path",
    "https://host:bad",
    "https://host/%zz",
    "https://host/ foo",
    "https://host/#section",
    "http://host?a=1",
    "https://[::1",
    "https://one,two/",
  ]) {
    expect(paste(text), text).toBe(false);
  }
  expect(update).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});

it("selects a protocol before checking the visibility of path fields and resets a stale root path", async () => {
  const { paste, input, values, update } = mount([host, port, scheme, { ...path, key: "contextPath", visible_when: { field: "scheme", one_of: ["HTTPS"] } }], { scheme: "HTTP" });
  paste("https://example.org:443/console");
  input.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(update).toHaveBeenCalledTimes(1);
  expect(values.value).toMatchObject({ listener: 443, scheme: "HTTPS", contextPath: "/console" });
  paste("https://example.org/");
  await nextTick();
  expect(values.value.contextPath).toBe("");
  expect(toast).not.toHaveBeenCalled();
});

it("saves the visible endpoint when protocol-specific ports and hidden hosts share bindings", async () => {
  const fields = [
    host,
    scheme,
    { ...host, key: "other_host", default: "unused.test", visible_when: { field: "scheme", one_of: ["other"] } },
    { ...port, key: "https_port", visible_when: { field: "scheme", one_of: ["HTTPS"] } },
    { ...port, key: "http_port", default: 80, visible_when: { field: "scheme", one_of: ["HTTP"] } },
  ];
  const { paste, config, values } = mount(fields, { scheme: "HTTP", http_port: 8080 });
  expect(paste("https://first.test:9443")).toBe(true);
  await nextTick();
  expect(values.value).toMatchObject({ scheme: "HTTPS", https_port: 9443, http_port: 8080 });
  expect(config()).toMatchObject({ host: "first.test", port: 9443 });
  expect(paste("http://second.test:8181")).toBe(true);
  await nextTick();
  expect(values.value).toMatchObject({ scheme: "HTTP", https_port: 9443, http_port: 8181 });
  expect(config()).toMatchObject({ host: "second.test", port: 8181 });
  expect(toast).not.toHaveBeenCalled();
});

it("uses the same final visible port for autofill and submission", () => {
  const { paste, config, values } = mount([host, port, { ...port, key: "override" }], { listener: 80 });
  expect(paste("https://service.test:9443")).toBe(true);
  expect(values.value).toMatchObject({ listener: 80, override: 9443 });
  expect(config().port).toBe(9443);
});

it("preserves the existing port when all port bindings are hidden and warns about the omitted port", () => {
  const hidden = { field: "scheme", one_of: ["HTTP"] };
  const { paste, config, values } = mount([host, scheme, { ...port, visible_when: hidden }, { ...port, key: "override", visible_when: hidden }], { scheme: "HTTP", listener: 80, override: 8181 });
  expect(paste("https://service.test:9443")).toBe(true);
  expect(values.value).toMatchObject({ listener: 80, override: 8181 });
  expect(config()).toMatchObject({ host: "service.test", port: 8181 });
  expect(toast).toHaveBeenCalledOnce();
});

it.each([80, 443])("leaves the URL intact when changing port would toggle a protocol field visible on %i", (visiblePort) => {
  const conditional = { ...scheme, visible_when: { field: "listener", one_of: [visiblePort] } };
  const { paste, update, values } = mount([host, port, conditional], { listener: 80, scheme: "HTTP" });
  expect(paste("https://service.test")).toBe(false);
  expect(update).not.toHaveBeenCalled();
  expect(values.value).toEqual({ listener: 80, scheme: "HTTP" });
});

it("leaves the URL intact if the path would select a different protocol field", () => {
  const alternate = { ...scheme, key: "endpoint_protocol", visible_when: { field: "context_path", one_of: ["/admin"] } };
  const { paste, update } = mount([host, port, alternate, scheme, path], { scheme: "HTTP", context_path: "/" });
  expect(paste("https://service.test/admin")).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("leaves the URL intact if filling the path would activate a different path field", () => {
  const alternate = { ...path, key: "base_path", visible_when: { field: "context_path", one_of: ["/admin"] } };
  const { paste, update } = mount([host, port, scheme, alternate, path], { context_path: "/" });
  expect(paste("https://service.test/admin")).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it.each([
  { stored: 8181, saved: 8181, warnings: 1 },
  { stored: undefined, saved: 8080, warnings: 1 },
  { stored: 443, saved: 443, warnings: 0 },
  { stored: 0, saved: 0, warnings: 0 },
])("checks HTTPS's implicit port against the final hidden port ($saved)", ({ stored, saved, warnings }) => {
  const hidden = { field: "scheme", one_of: ["HTTP"] };
  const { paste, config, values } = mount([host, scheme, { ...port, visible_when: hidden }, { ...port, key: "override", visible_when: hidden }], { scheme: "HTTP", listener: 80, override: stored });
  expect(paste("https://service.test")).toBe(true);
  expect(values.value).toMatchObject({ scheme: "HTTPS", listener: 80, override: stored });
  expect(config()).toMatchObject({ host: "service.test", port: saved });
  expect(toast).toHaveBeenCalledTimes(warnings);
});

it("leaves a pasted URL intact when filling the path would switch the active port", () => {
  const adminPort = { ...port, key: "admin_port", visible_when: { field: "context_path", one_of: ["/admin"] } };
  const { paste, update } = mount([host, scheme, port, path, adminPort], { listener: 80, admin_port: 8080 });
  expect(paste("https://service.test:9443/admin")).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("leaves a pasted URL intact if the protocol would switch to a different host", () => {
  const { paste, update } = mount([{ ...host, visible_when: { field: "scheme", one_of: ["HTTP"] } }, scheme, { ...host, key: "https_host", visible_when: { field: "scheme", one_of: ["HTTPS"] } }, port], { scheme: "HTTP" });
  expect(paste("https://service.test:9443")).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it.each(["https://example.org", "http://[::1]/app:8080"])("allows a provider without a port binding to derive its default from %s", (url) => {
  const { paste, values } = mount([host, scheme, path]);
  expect(paste(url)).toBe(true);
  expect(values.value.scheme).toBe(new URL(url).protocol.slice(0, -1).toUpperCase());
  expect(toast).not.toHaveBeenCalled();
});

it.each(["https://service.example:9443/root", "https://[::1]:443/root"])("warns when an explicit port cannot be stored for %s", (url) => {
  const { paste, values } = mount([host, scheme, path]);
  expect(paste(url)).toBe(true);
  expect(values.value).toEqual({ address: new URL(url).hostname, scheme: "HTTPS", context_path: "/root" });
  expect(toast).toHaveBeenCalledOnce();
});

it("does not silently invent a protocol selection even without an explicit port", async () => {
  const { paste, values } = mount([host, { ...scheme, options: [{ label: "HTTP", value: "http" }] }, path], { scheme: "http" });
  paste("https://service.example/root");
  await nextTick();
  expect(values.value).toEqual({ address: "service.example", scheme: "http", context_path: "/root" });
  expect(toast).toHaveBeenCalledTimes(1);
});

it.each([[host], [{ ...host, binding: "config" as const }, port], [host, { key: "scheme", label: "Secret", type: "password" as const }]])("preserves providers that accept unsplit endpoints (%#)", (...fields) => {
  const { paste, update } = mount(fields);
  expect(paste("https://console.example/path")).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("does not let a pending text input undo a same-tick blur", async () => {
  const { input, values } = mount();
  input.value = "http://example.org:65535/console/";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(values.value).toEqual({ address: "example.org", listener: 65535, scheme: "HTTP", context_path: "/console" });
  await nextTick();
  expect(input.value).toBe("example.org");
});

it("keeps plugin-specific fields and concealed bindings intact", () => {
  const { paste, values } = mount([host, { ...port, binding: "config" }, { ...path, key: "path" }, scheme], { path: "/opt/example", listener: 22 });
  paste("http://host.example:8080/admin");
  expect(values.value).toEqual({ address: "host.example", scheme: "HTTP", listener: 22, path: "/opt/example" });
  expect(toast).toHaveBeenCalledTimes(1);
});
