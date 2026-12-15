// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import SidebarTreeItemDialogs from "../SidebarTreeItemDialogs.vue";

const mountedApps: ReturnType<typeof createApp>[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

function controller() {
  return reactive({
    node: { id: "mongo:app", label: "app", type: "mongo-db", database: "app" },
    t: (key: string) => i18n.global.t(key),
    highlight: (value: string) => value,
    showDeleteConfirm: false,
    showMoveToNewGroupDialog: false,
    showDeleteGroupConfirm: false,
    showRenameObjectDialog: false,
    showStructurePreviewDialog: false,
    showStructureDocCopyDialog: false,
    showDuplicateDialog: false,
    showPasteDialog: false,
    showCreateDatabaseDialog: false,
    showCreateDatabasePreviewDialog: false,
    showEditDatabasePropertiesDialog: false,
    showCreateNacosNamespaceDialog: false,
    showEditNacosNamespaceDialog: false,
    showRenameMongoCollectionDialog: false,
    showCloneMongoCollectionDialog: false,
    showCreateMongoIndexDialog: false,
    showMongoIndexManagerDialog: false,
    showRedisDatabaseAliasDialog: false,
    showCreateSchemaDialog: false,
    showEditSchemaCommentDialog: false,
    showCreateMongoCollectionDialog: true,
    createMongoCollectionName: "",
    createMongoCollectionError: "",
    createMongoCollectionLoading: false,
    confirmCreateMongoCollection: vi.fn(),
  });
}

async function mount(ctrl: ReturnType<typeof controller>, onClosed?: () => void) {
  const app = createApp(defineComponent({ setup: () => () => h(SidebarTreeItemDialogs, { controller: ctrl, onClosed }) }));
  mountedApps.push(app);
  app.use(i18n);
  app.mount(document.createElement("div"));
  await nextTick();
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function footerButtons(dialog: HTMLElement | null): HTMLButtonElement[] {
  const footer = dialog?.querySelector<HTMLElement>('[data-slot="dialog-footer"], .dialog-footer, footer');
  return footer ? Array.from(footer.querySelectorAll("button")) : Array.from(dialog?.querySelectorAll("button") ?? []).slice(-2);
}

describe("SidebarTreeItemDialogs create collection", () => {
  it("renders the dialog with a disabled confirm button until a name is entered", async () => {
    const ctrl = controller();
    const dialog = await mount(ctrl);
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(i18n.global.t("contextMenu.createCollection"));
    const buttons = footerButtons(dialog);
    expect(buttons.at(-1)?.disabled).toBe(true);
  });

  it("confirms with the entered name and blocks while loading", async () => {
    const ctrl = controller();
    ctrl.createMongoCollectionName = "logs";
    const dialog = await mount(ctrl);
    await nextTick();
    const confirm = footerButtons(dialog).at(-1);
    expect(confirm?.disabled).toBe(false);
    confirm?.click();
    expect(ctrl.confirmCreateMongoCollection).toHaveBeenCalledTimes(1);

    ctrl.createMongoCollectionLoading = true;
    await nextTick();
    expect(footerButtons(dialog).at(-1)?.disabled).toBe(true);
  });

  it("shows the backend error inside the dialog", async () => {
    const ctrl = controller();
    ctrl.createMongoCollectionError = "boom";
    const dialog = await mount(ctrl);
    expect(dialog?.textContent).toContain("boom");
  });

  it("closes on escape when idle and shows the built-in close button", async () => {
    const ctrl = controller();
    const dialog = await mount(ctrl);
    expect(dialog?.querySelector('[data-slot="dialog-close"]')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ctrl.showCreateMongoCollectionDialog).toBe(false));
  });

  it("keeps the dialog open and hides the close button while a creation request is in flight", async () => {
    const ctrl = controller();
    ctrl.createMongoCollectionLoading = true;
    const dialog = await mount(ctrl);
    await nextTick();
    expect(dialog?.querySelector('[data-slot="dialog-close"]')).toBeNull();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(ctrl.showCreateMongoCollectionDialog).toBe(true);
  });

  it("emits closed once when the create dialog closes so the host controller is released", async () => {
    const ctrl = controller();
    const closed = vi.fn();
    await mount(ctrl, closed);
    expect(closed).not.toHaveBeenCalled();

    ctrl.showCreateMongoCollectionDialog = false;
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  });
});
