// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import MessageBrowser from "../MessageBrowser.vue";

vi.mock("@/lib/backend/api", () => ({
  mqPeekMessages: vi.fn(async () => [{ position: 1, properties: {}, headers: {}, payloadBase64: "CAE=" }]),
}));
vi.mock("../KafkaMessageResults.vue", () => ({
  default: {
    props: ["protobuf"],
    emits: ["update:protobuf"],
    setup(props: { protobuf?: { messageType: string } }, { emit }: { emit: (event: string, value?: unknown) => void }) {
      return () =>
        h(
          "button",
          {
            id: "schema",
            onClick: () => emit("update:protobuf", props.protobuf ? undefined : { file: new File([], "orders.pb"), messageType: "orders.Event" }),
          },
          props.protobuf?.messageType ?? "raw",
        );
    },
  },
}));

let app: App;
afterEach(() => app.unmount());

function mountBrowser() {
  const connectionId = ref("connection-a");
  const topic = ref("orders");
  const host = document.createElement("div");
  app = createApp(() => h(MessageBrowser, { connectionId: connectionId.value, topic: { tenant: "", namespace: "", topic: topic.value, persistent: true }, mqSystemKind: "kafka", kafkaTable: true }));
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  async function open(name: string) {
    topic.value = name;
    await nextTick();
    host.querySelector<HTMLButtonElement>('[data-testid="kafka-load-empty"]')!.click();
    await vi.waitFor(() => expect(host.querySelector("#schema")).not.toBeNull());
    return host.querySelector<HTMLButtonElement>("#schema")!;
  }
  return { connectionId, open };
}

describe("Kafka topic schema selection", () => {
  it("restores the local selection only for this topic and connection until disabled", async () => {
    const { open, connectionId } = mountBrowser();
    (await open("orders")).click();
    expect((await open("payments")).textContent).toBe("raw");
    const restored = await open("orders");
    expect(restored.textContent).toBe("orders.Event");
    restored.click();
    await open("payments");
    const cleared = await open("orders");
    expect(cleared.textContent).toBe("raw");
    cleared.click();
    connectionId.value = "connection-b";
    expect((await open("orders")).textContent).toBe("raw");
  });

  it("keeps a revisited topic when a thirteenth schema evicts the least recently used topic", async () => {
    const { open } = mountBrowser();
    for (let i = 0; i < 12; i++) (await open("topic-" + i)).click();
    expect((await open("topic-0")).textContent).toBe("orders.Event");
    (await open("topic-12")).click();
    expect((await open("topic-0")).textContent).toBe("orders.Event");
    expect((await open("topic-1")).textContent).toBe("raw");
  });
});
