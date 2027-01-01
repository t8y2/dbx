// What mq_script.rs calls: the web client's decoder for Protocol Buffers. It is a worker,
// which takes its request as a message and answers with one.
import "./mq-engine";
import type { KafkaProtobufPreview } from "@/lib/mq/kafkaProtobuf.worker";

interface Worker {
  onmessage?: (event: { data: unknown }) => void;
  postMessage: (answer: KafkaProtobufPreview) => void;
}

const worker: Worker = { postMessage: () => undefined };
(globalThis as unknown as { self: Worker }).self = worker;
// An import would run before there is a worker.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("@/lib/mq/kafkaProtobuf.worker");

export function protobuf(request: { text: string; messageType?: string; payloadBase64: string }) {
  let answer: KafkaProtobufPreview = { error: "kafkaProtoInvalid" };
  worker.postMessage = (given) => {
    answer = given;
  };
  worker.onmessage?.({ data: request });
  return answer;
}
