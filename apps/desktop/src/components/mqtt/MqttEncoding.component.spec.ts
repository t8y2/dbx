// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import zhMessages from "@/i18n/locales/zh-CN";
import { mqttPublish } from "@/lib/backend/api";
import { PAYLOAD_ENCODINGS, PAYLOAD_ENCODING_LABELS, decodePayload, encodePayload, type PayloadEncoding } from "@/lib/mqtt/mqttPayloadCodec";
import MqttAdminConsole from "./MqttAdminConsole.vue";

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: vi.fn() }));
vi.mock("pinia", () => ({ getActivePinia: () => undefined }));
vi.mock("@/lib/backend/api", () => ({
  mqttGetBrokerInfo: vi.fn(async () => ({ connected: true, brokerUrl: "模拟 MQTT", protocolVersion: "v5" })),
  mqttListTopics: vi.fn(async () => []),
  mqttListSavedTopicConfigs: vi.fn(async () => []),
  mqttListSubscriptionStatuses: vi.fn(async () => []),
  mqttGetMessages: vi.fn(async () => [{ topic: "test/encoding", payloadBase64: "SGVsbG8=", payloadText: "Hello", receivedAtMs: 1, qos: 0, retain: false }]),
  mqttPublish: vi.fn(async () => undefined),
  mqttSubscribe: vi.fn(),
  mqttUnsubscribe: vi.fn(),
  mqttSaveTopicConfig: vi.fn(),
  mqttDeleteTopicConfig: vi.fn(),
  mqttClearMessages: vi.fn(),
  mqttDeleteMessage: vi.fn(),
}));

let app: App;
let host: HTMLDivElement;

function encodingTrigger(index: number): HTMLButtonElement {
  return host.querySelectorAll<HTMLButtonElement>('button[aria-label="Payload 编码"]')[index]!;
}

async function openEncoding(index: number) {
  encodingTrigger(index).click();
  await nextTick();
  const menu = document.body.querySelector('[role="menu"]')!;
  expect(menu).not.toBeNull();
  expect([...menu.querySelectorAll('[role="menuitemradio"]')].map((item) => item.textContent?.trim())).toEqual(PAYLOAD_ENCODINGS.map((encoding) => PAYLOAD_ENCODING_LABELS[encoding]));
  return menu;
}

async function selectEncoding(index: number, encoding: PayloadEncoding) {
  const menu = await openEncoding(index);
  const item = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((button) => button.textContent?.trim() === PAYLOAD_ENCODING_LABELS[encoding])!;
  item.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  await nextTick();
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(encodingTrigger(index).textContent).toBe(PAYLOAD_ENCODING_LABELS[encoding]);
  const reopened = await openEncoding(index);
  expect([...reopened.querySelectorAll('[aria-checked="true"]')].map((button) => button.textContent?.trim())).toEqual([PAYLOAD_ENCODING_LABELS[encoding]]);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await nextTick();
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(MqttAdminConsole, { connectionId: "encoding-test", initialTopic: "test/encoding" });
  const zh = zhMessages as { connection: Record<string, string>; common: Record<string, string> };
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { connection: zh.connection, common: zh.common } } }));
  app.mount(host);
  await vi.waitFor(() => expect(host.textContent).toContain("Hello"));
  await nextTick();
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  localStorage.clear();
});

it.each(PAYLOAD_ENCODINGS)("消息编码切换为 %s 后更新内容和选中标记，发布编码保持独立", async (encoding) => {
  await selectEncoding(0, encoding);
  expect(host.textContent).toContain(decodePayload("SGVsbG8=", encoding));
  expect(encodingTrigger(1).textContent).toBe("Plaintext");
});

const publishInputs: Record<PayloadEncoding, string> = { plaintext: "Hello", json: '{ "ok": true }', base64: "SGVsbG8=", hex: "48 65 6c 6c 6f", cbor: '{"ok":true}', msgpack: '{"ok":true}' };

it.each(PAYLOAD_ENCODINGS)("发布编码切换为 %s 后更新选中标记并按所选编码发送", async (encoding) => {
  await selectEncoding(1, encoding);
  expect(encodingTrigger(0).textContent).toBe("Plaintext");
  const textarea = host.querySelector("textarea")!;
  textarea.value = publishInputs[encoding];
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const publishButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "发布消息")!;
  expect(publishButton.disabled).toBe(false);
  publishButton.click();
  await vi.waitFor(() => expect(mqttPublish).toHaveBeenCalledWith("encoding-test", expect.objectContaining({ topic: "test/encoding", payloadBase64: encodePayload(publishInputs[encoding], encoding), payloadText: encoding === "plaintext" ? publishInputs[encoding] : null })));
});
