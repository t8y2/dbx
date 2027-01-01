import protobuf from "protobufjs";
import "protobufjs/ext/descriptor";

export interface KafkaProtobufPreview {
  types?: string[];
  text?: string;
  error?: "kafkaProtoInvalid" | "kafkaProtoMismatch" | "kafkaProtoLimit";
}

interface Request {
  text: string | Uint8Array;
  messageType?: string;
  payloadBase64: string;
}

function messageTypes(scope: protobuf.NamespaceBase): string[] {
  const types: string[] = [];
  for (const child of scope.nestedArray) {
    if (child instanceof protobuf.Type) types.push(child.fullName.slice(1));
    if (child instanceof protobuf.Namespace) types.push(...messageTypes(child));
  }
  return types;
}

function preview({ text: source, messageType, payloadBase64 }: Request): KafkaProtobufPreview {
  // Parse the chosen file only. Never resolve imports from the network or disk.
  let root: protobuf.Root;
  if (typeof source === "string") {
    const parsed = protobuf.parse(source, { keepCase: true });
    if (parsed.imports?.length || parsed.weakImports?.length) return { error: "kafkaProtoInvalid" };
    root = parsed.root;
    root.resolveAll();
  } else {
    // 描述符集自带依赖的消息定义，缺失类型由 fromDescriptor 在内存中解析时报错。
    root = protobuf.Root.fromDescriptor(source, { keepCase: true });
  }
  const types = messageTypes(root);
  if (!types.length) return { error: "kafkaProtoInvalid" };
  const name = messageType ?? (types.length === 1 ? types[0] : undefined);
  if (!name || !types.includes(name)) return { types };
  try {
    const type = root.lookupType(name);
    const bytes = Uint8Array.from(atob(payloadBase64), (char) => char.charCodeAt(0));
    if (bytes.length > 1024 * 1024) return { types, error: "kafkaProtoLimit" };
    const decoded = type.decode(bytes);
    const object = type.toObject(decoded, { longs: String, enums: String, bytes: String, json: true });
    // A different message type can decode cleanly with only unknown fields.
    if (!bytes.length || !Object.keys(object).length) return { types, error: "kafkaProtoMismatch" };
    const text = JSON.stringify(object, null, 2);
    return text.length > 2 * 1024 * 1024 ? { types, error: "kafkaProtoLimit" } : { types, text };
  } catch {
    return { types, error: "kafkaProtoMismatch" };
  }
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  try {
    self.postMessage(preview(data));
  } catch {
    self.postMessage({ error: "kafkaProtoInvalid" });
  }
};
