import { createApp } from "vue";
import CsvEncodingDialog from "@/components/export/CsvEncodingDialog.vue";
import i18n from "@/i18n";
import type { CsvEncoding } from "./csvEncoding";

export function showCsvEncodingDialog(initialEncoding: CsvEncoding): Promise<CsvEncoding | null> {
  if (typeof document === "undefined") return Promise.resolve(initialEncoding);
  return new Promise((resolve) => {
    const container = document.body.appendChild(document.createElement("div"));
    const app = createApp(CsvEncodingDialog, {
      initialEncoding,
      onFinish(encoding: CsvEncoding | null) {
        app.unmount();
        container.remove();
        resolve(encoding);
      },
    });
    app.use(i18n);
    app.mount(container);
  });
}
