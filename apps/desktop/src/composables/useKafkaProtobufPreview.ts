import { computed, shallowRef, watch, type Ref } from "vue";
import type { KafkaProtobufPreview } from "@/lib/mq/kafkaProtobuf.worker";

export interface KafkaProtobufSchema {
  file: File;
  messageType?: string;
}

export function useKafkaProtobufPreview(schema: Ref<KafkaProtobufSchema | undefined>, payload: Ref<string | undefined>) {
  // WebKit can read a selected file here but fail to read its clone inside a worker.
  // The lazy read runs after the size check and is shared across row changes.
  const source = computed(() => {
    const file = schema.value?.file;
    if (!file) return;
    // protoc 的描述符输出没有固定后缀，只有 .proto 按源文件读取。
    return /\.proto$/i.test(file.name) ? file.text() : file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  });
  const preview = shallowRef<KafkaProtobufPreview>();
  watch(
    [schema, payload],
    ([selection, payloadBase64], _previous, onCleanup) => {
      preview.value = undefined;
      if (!selection || payloadBase64 === undefined) return;
      if (selection.file.size > 256 * 1024 || payloadBase64.length > Math.ceil((1024 * 1024) / 3) * 4) {
        preview.value = { error: "kafkaProtoLimit" };
        return;
      }

      // Decode only the selected value. Changing rows also cancels a busy parser.
      let worker: Worker | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      function stop() {
        clearTimeout(timer);
        worker?.terminate();
        worker = undefined;
      }
      function finish(result: KafkaProtobufPreview) {
        if (!worker) return;
        stop();
        preview.value = result;
      }
      onCleanup(stop);
      try {
        worker = new Worker(new URL("../lib/mq/kafkaProtobuf.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<KafkaProtobufPreview>) => finish(event.data);
        worker.onerror = () => finish({ error: "kafkaProtoInvalid" });
        timer = setTimeout(() => finish({ error: "kafkaProtoLimit" }), 5000);
        source.value?.then((text) => worker?.postMessage({ text, messageType: selection.messageType, payloadBase64 })).catch(() => finish({ error: "kafkaProtoInvalid" }));
      } catch {
        stop();
        preview.value = { error: "kafkaProtoInvalid" };
      }
    },
    { immediate: true },
  );
  return preview;
}
