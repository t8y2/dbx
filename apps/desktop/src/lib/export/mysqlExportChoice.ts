import { createApp } from "vue";
import i18n from "@/i18n";
import MysqlExportPlanDialog from "@/components/export/MysqlExportPlanDialog.vue";
import type { MysqlExportPlan } from "./mysqlExportPlan";

export function chooseMysqlExportPlan(plan: MysqlExportPlan) {
  return new Promise<"original" | "optimized" | "cancel">((resolve) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const app = createApp(MysqlExportPlanDialog, {
      plan,
      onChoose: (choice: "original" | "optimized" | "cancel") => {
        resolve(choice);
        app.unmount();
        container.remove();
      },
    });
    app.use(i18n);
    app.mount(container);
  });
}
