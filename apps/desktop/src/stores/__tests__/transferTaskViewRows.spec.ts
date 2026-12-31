import { createPinia } from "pinia";
import { expect, it, vi } from "vitest";
import { useTransferTaskStore } from "../transferTaskStore";
import type { TransferTaskLibrary } from "@/types/database";
let persisted: TransferTaskLibrary | undefined;
vi.mock("@/lib/backend/api", () => ({
  loadTransferTaskLibrary: async () => persisted,
  saveTransferTaskLibrary: async (library: TransferTaskLibrary) => {
    persisted = library;
  },
}));
it("round-trips view selection, rebuild intent and renames, without persisting destructive confirmation", async () => {
  const first = useTransferTaskStore(createPinia());
  const task = await first.saveTask({
    name: "snapshot",
    config: {
      sourceConnectionId: "oracle",
      sourceDatabase: "db",
      targetConnectionId: "kingbase",
      targetDatabase: "db",
      objects: { TABLE: ["orders"], VIEW: ["ACTIVE_ORDERS"] },
      oracleViewsAsTables: true,
      mode: "append",
      content: "structureAndData",
      targetTableNameCase: "preserve",
      quoteTargetColumnNames: true,
      batchSize: 1000,
      dropTargetBeforeCreate: true,
      dropTargetConfirmed: true,
      targetTableNames: { ACTIVE_ORDERS: "snapshot" },
    },
  });
  const reopened = useTransferTaskStore(createPinia());
  await reopened.initFromStorage();
  expect(reopened.getTask(task.id)?.config).toMatchObject({ objects: { TABLE: ["orders"], VIEW: ["ACTIVE_ORDERS"] }, oracleViewsAsTables: true, dropTargetBeforeCreate: true, dropTargetConfirmed: false, targetTableNames: { ACTIVE_ORDERS: "snapshot" } });
});
