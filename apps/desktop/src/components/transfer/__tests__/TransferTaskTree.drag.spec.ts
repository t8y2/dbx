// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useTransferTaskStore } from "@/stores/transferTaskStore";
import type { TransferTask, TransferTaskFolder } from "@/types/database";
import TransferTaskTree from "../TransferTaskTree.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
const timestamp = "2026-10-01T00:00:00Z";

function makeFolder(id: string, name: string): TransferTaskFolder {
  return { id, name, createdAt: timestamp, updatedAt: timestamp };
}

function makeTask(id: string, name: string, folderId?: string): TransferTask {
  return {
    id,
    name,
    folderId,
    config: {
      sourceConnectionId: "src",
      sourceDatabase: "app",
      targetConnectionId: "dst",
      targetDatabase: "app_copy",
      objects: { TABLE: ["users"] },
      content: "both",
      mode: "insert",
      targetTableNameCase: "preserve",
      quoteTargetColumnNames: false,
      batchSize: 1000,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

async function mountTree() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useTransferTaskStore();
  store.loadState = "loaded";
  store.folders = [makeFolder("f1", "Nightly"), makeFolder("f2", "Archive")];
  store.tasks = [makeTask("t1", "sync_users", "f1"), makeTask("t2", "sync_orders", "f1")];

  const moveTaskToFolder = vi.spyOn(store, "moveTaskToFolder").mockResolvedValue(undefined);
  const reorderTasks = vi.spyOn(store, "reorderTasks").mockResolvedValue(undefined);
  const onSelect = vi.fn();

  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup: () => () => h(TransferTaskTree, { selectedTaskId: null, onSelect }),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await nextTick();

  return { host, moveTaskToFolder, reorderTasks, onSelect };
}

function rowByLabel(host: HTMLElement, text: string): HTMLElement {
  const label = [...host.querySelectorAll<HTMLElement>(".dbx-transfer-task-drag-label")].find((el) => el.textContent?.includes(text));
  expect(label).toBeDefined();
  return label!.parentElement as HTMLElement;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
});

describe("TransferTaskTree trackpad drag guard (issue #16494)", () => {
  it("selects a task on trackpad tap (buttons=0) or sub-threshold jitter without dragging", async () => {
    const { host, moveTaskToFolder, reorderTasks, onSelect } = await mountTree();
    const taskRow = rowByLabel(host, "sync_users");
    const targetFolder = rowByLabel(host, "Archive");

    // macOS trackpad tap (buttons=0) with immediate cursor motion.
    taskRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 0, clientX: 40, clientY: 60 }));
    targetFolder.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0, clientX: 40, clientY: 140 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 40, clientY: 140 }));
    taskRow.click();
    await nextTick();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(moveTaskToFolder).not.toHaveBeenCalled();
    expect(reorderTasks).not.toHaveBeenCalled();

    // Small click jitter (6px, 6px -> 8.49px < 10px).
    taskRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 40, clientY: 60 }));
    targetFolder.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 46, clientY: 66 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 46, clientY: 66 }));
    taskRow.click();
    await nextTick();

    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(moveTaskToFolder).not.toHaveBeenCalled();
  });

  it("moves a task into another folder on an intentional drag >= threshold", async () => {
    const { host, moveTaskToFolder, onSelect } = await mountTree();
    const taskRow = rowByLabel(host, "sync_users");
    const targetFolder = rowByLabel(host, "Archive");

    taskRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 40, clientY: 60 }));
    targetFolder.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 40, clientY: 120 }));
    await nextTick();
    expect(taskRow.classList.contains("opacity-50")).toBe(true);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 40, clientY: 120 }));
    taskRow.click();
    await nextTick();

    expect(moveTaskToFolder).toHaveBeenCalledWith("t1", "f2");
    expect(onSelect).not.toHaveBeenCalled();
  });
});
