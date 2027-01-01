import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FileDescriptorSet, type IFileDescriptorProto } from "protobufjs/ext/descriptor";
import type { KafkaProtobufPreview } from "../kafkaProtobuf.worker";

const worker = { onmessage: vi.fn(), postMessage: vi.fn<(result: KafkaProtobufPreview) => void>() };
beforeAll(async () => {
  vi.stubGlobal("self", worker);
  await import("../kafkaProtobuf.worker");
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const order: IFileDescriptorProto = {
  name: "orders.proto",
  package: "orders",
  syntax: "proto3",
  dependency: ["warehouse.proto"],
  messageType: [
    {
      name: "Event",
      field: [
        { name: "event_id", number: 1, label: 1, type: 3 },
        { name: "warehouse", number: 2, label: 1, type: 11, typeName: ".stock.Warehouse" },
      ],
    },
  ],
};
const warehouse: IFileDescriptorProto = {
  name: "warehouse.proto",
  package: "stock",
  syntax: "proto3",
  messageType: [{ name: "Warehouse", field: [{ name: "label", number: 1, label: 1, type: 9 }] }],
};

function preview(text: string | Uint8Array, messageType?: string, payloadBase64 = "CIGAgICAgIAQEhEKD+WNjuS4nOS4gOWPt+S7kw==") {
  worker.postMessage.mockClear();
  worker.onmessage({ data: { text, messageType, payloadBase64 } });
  expect(worker.postMessage).toHaveBeenCalledOnce();
  return worker.postMessage.mock.calls[0]![0];
}

describe("Kafka Protobuf value preview", () => {
  it("resolves bundled message dependencies and keeps field names and int64 precision", () => {
    const bytes = FileDescriptorSet.encode({ file: [order, warehouse] }).finish();
    expect(preview(bytes)).toEqual({ types: ["orders.Event", "stock.Warehouse"] });
    const result = preview(bytes, "orders.Event");
    expect(JSON.parse(result.text!)).toEqual({ event_id: "9007199254740993", warehouse: { label: "华东一号仓" } });
    expect(preview(bytes, "orders.Event", "////").error).toBe("kafkaProtoMismatch");
  });

  it("rejects unresolved or corrupt descriptors and does not follow text imports", () => {
    expect(preview(FileDescriptorSet.encode({ file: [order] }).finish()).error).toBe("kafkaProtoInvalid");
    expect(preview(new Uint8Array([10, 255])).error).toBe("kafkaProtoInvalid");
    expect(preview('syntax = "proto3"; import "warehouse.proto"; message Event { int64 event_id = 1; }').error).toBe("kafkaProtoInvalid");
  });

  it("still previews a single text definition without selecting a type", () => {
    const result = preview('syntax = "proto3"; message Event { int64 event_id = 1; }');
    expect(JSON.parse(result.text!)).toEqual({ event_id: "9007199254740993" });
  });
});
