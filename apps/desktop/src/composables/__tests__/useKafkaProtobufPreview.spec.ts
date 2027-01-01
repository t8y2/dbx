import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { useKafkaProtobufPreview, type KafkaProtobufSchema } from "../useKafkaProtobufPreview";

const workers: PreviewWorker[] = [];
class PreviewWorker {
  postMessage = vi.fn();
  terminate = vi.fn();
  onmessage?: (event: { data: { text: string } }) => void;
  constructor() {
    workers.push(this);
  }
}

let scope: ReturnType<typeof effectScope>;
beforeEach(() => {
  scope = effectScope();
  workers.length = 0;
  vi.stubGlobal("Worker", PreviewWorker);
});
afterEach(() => {
  scope.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(file: File) {
  const schema = shallowRef<KafkaProtobufSchema>({ file, messageType: "orders.Event" });
  const payload = shallowRef("CAE=");
  const preview = scope.run(() => useKafkaProtobufPreview(schema, payload))!;
  return { schema, payload, preview };
}

describe("Kafka Protobuf file reads", () => {
  it.each(["orders.pb", "orders.binpb", "orders.fds", "descriptor"])("sends the exact bytes from %s and reuses the read across rows", async (name) => {
    const bytes = new Uint8Array([10, 2, 0, 255]);
    const file = new File([bytes], name);
    const read = vi.spyOn(file, "arrayBuffer");
    const { payload } = mount(file);
    await vi.waitFor(() => expect(workers[0]!.postMessage).toHaveBeenCalledWith({ text: bytes, messageType: "orders.Event", payloadBase64: "CAE=" }));
    payload.value = "CAI=";
    await vi.waitFor(() => expect(workers[1]!.postMessage).toHaveBeenCalledWith({ text: bytes, messageType: "orders.Event", payloadBase64: "CAI=" }));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("only reads .proto as source text", async () => {
    const { preview } = mount(new File(["message Event {}"], "orders.PROTO"));
    await vi.waitFor(() => expect(workers[0]!.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "message Event {}" })));
    expect(preview.value).toBeUndefined();
  });

  it("does not dispatch a failed read or read oversized files", async () => {
    const file = new File([], "orders.desc");
    vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("unreadable"));
    const { schema, preview } = mount(file);
    await vi.waitFor(() => expect(preview.value?.error).toBe("kafkaProtoInvalid"));
    expect(workers[0]!.postMessage).not.toHaveBeenCalled();
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    const large = new File([new Uint8Array(256 * 1024 + 1)], "large.bin");
    const read = vi.spyOn(large, "arrayBuffer");
    schema.value = { file: large };
    await nextTick();
    expect(preview.value?.error).toBe("kafkaProtoLimit");
    expect(read).not.toHaveBeenCalled();
    expect(workers).toHaveLength(1);
  });

  it("discards late file reads and worker replies after changing schemas", async () => {
    const file = new File([], "slow.protoset");
    let finish!: (buffer: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(
      new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      }),
    );
    const { schema, preview } = mount(file);
    schema.value = { file: new File(["message Event {}"], "current.proto") };
    await vi.waitFor(() => expect(workers[1]!.postMessage).toHaveBeenCalledOnce());
    workers[1]!.onmessage!({ data: { text: "current" } });
    finish(new ArrayBuffer(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    workers[0]!.onmessage!({ data: { text: "stale" } });
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    expect(workers[0]!.postMessage).not.toHaveBeenCalled();
    expect(preview.value?.text).toBe("current");
  });
});
