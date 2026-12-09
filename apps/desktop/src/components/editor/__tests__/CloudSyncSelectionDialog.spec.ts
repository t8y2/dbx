// @vitest-environment happy-dom

import { createApp, defineComponent, h, isProxy, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncSelection, SyncSnapshotCatalog } from "@/lib/backend/api";

function passthrough(tag: string) {
  return defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    },
  });
}

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/ui/button", () => ({ Button: passthrough("button") }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: defineComponent({
    props: { open: Boolean },
    setup(props, { slots }) {
      return () => (props.open ? h("div", slots.default?.()) : null);
    },
  }),
  DialogContent: passthrough("div"),
  DialogDescription: passthrough("div"),
  DialogFooter: passthrough("div"),
  DialogHeader: passthrough("div"),
  DialogTitle: passthrough("div"),
}));

import CloudSyncSelectionDialog from "@/components/editor/CloudSyncSelectionDialog.vue";

const catalog: SyncSnapshotCatalog = {
  exportedAt: "2026-09-29T00:00:00Z",
  appVersion: "0.6.27",
  hasEncryptedSecrets: false,
  connections: [{ id: "connection-1", label: "Primary" }],
  connectionSecrets: [],
  tunnelProfiles: [],
  tunnelSecrets: [],
  savedSqlFolders: [],
  savedSqlFiles: [],
  desktopSettings: [],
  editorSettings: [],
  aiConfigs: [],
  aiConfigsLocked: false,
  pluginUiStorage: [],
  pluginUiStorageLocked: false,
  hasSidebarLayout: false,
  hasPinnedTreeNodeIds: false,
};

let app: ReturnType<typeof createApp> | undefined;
let root: HTMLDivElement | undefined;

afterEach(() => {
  app?.unmount();
  root?.remove();
  app = undefined;
  root = undefined;
});

describe.each([
  ["restore", "settings.syncSelectionRestoreAction"],
  ["upload", "settings.syncSelectionUploadAction"],
] as const)("CloudSyncSelectionDialog %s confirmation", (mode, actionLabel) => {
  it("emits a detached plain selection and closes", async () => {
    const confirmed: SyncSelection[] = [];
    const openUpdates: boolean[] = [];

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(
      defineComponent({
        setup() {
          const open = ref(true);
          const reactiveCatalog = ref(catalog);
          return () =>
            h(CloudSyncSelectionDialog, {
              open: open.value,
              mode,
              catalog: reactiveCatalog.value,
              "onUpdate:open": (value: boolean) => {
                openUpdates.push(value);
                open.value = value;
              },
              onConfirm: (selection: SyncSelection) => confirmed.push(selection),
            });
        },
      }),
    );
    app.mount(root);
    await nextTick();

    const confirmButton = Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === actionLabel);
    expect(confirmButton).toBeDefined();

    confirmButton?.click();
    await nextTick();

    expect(confirmed).toHaveLength(1);
    expect(isProxy(confirmed[0])).toBe(false);
    expect(() => structuredClone(confirmed[0])).not.toThrow();
    // Selecting every item in a category emits `undefined` ("whole category") so full syncs propagate deletions.
    expect(confirmed[0].connections).toBeUndefined();
    expect(openUpdates).toEqual([false]);
    expect(root.textContent).not.toContain(actionLabel);
  });

  it("emits an explicit subset array when only some connections are selected and an empty array when unchecked", async () => {
    const confirmed: SyncSelection[] = [];
    const multiCatalog: SyncSnapshotCatalog = {
      ...catalog,
      connections: [
        { id: "connection-1", label: "Primary" },
        { id: "connection-2", label: "Secondary" },
      ],
      hasSidebarLayout: true,
    };

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: multiCatalog,
      onConfirm: (selection: SyncSelection) => confirmed.push(selection),
    });
    app.mount(root);
    await nextTick();

    const connectionsSection = root.querySelectorAll("details")[0];
    const children = Array.from(connectionsSection.querySelectorAll<HTMLInputElement>("label input"));
    children[1].click();
    await nextTick();

    const confirmButton = Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === actionLabel)!;
    confirmButton.click();
    await nextTick();
    expect(confirmed[0].connections).toEqual(["connection-1"]);

    // Unchecking the entire category keeps an explicit empty array so local connections are preserved.
    connectionsSection.querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();
    connectionsSection.querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();
    confirmButton.click();
    await nextTick();
    expect(confirmed[1].connections).toEqual([]);
  });

  it("keeps all four typography roles and their migration marker in an Appearance-only selection", async () => {
    const typography = ["uiFontFamily", "sidebarFontSize", "aiFontFamily", "aiFontSize", "fontFamily", "fontSize", "tableFontFamily", "tableFontSize", "typographyVersion"];
    const confirmed: SyncSelection[] = [];
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: { ...catalog, editorSettings: [...typography, "executeMode"].map((id) => ({ id, label: id })) },
      onConfirm: (selection: SyncSelection) => confirmed.push(selection),
    });
    app.mount(root);
    await nextTick();

    const settings = [...root.querySelectorAll("details")].find((section) => section.querySelector("summary")?.textContent?.includes("settings.syncSelectionPersonalSettings"))!;
    settings.querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();
    const appearance = [...settings.querySelectorAll("label")].find((label) => label.textContent?.includes("settings.appearanceTab"))!;
    appearance.querySelector("input")!.click();
    await nextTick();
    [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === actionLabel)!.click();

    expect(confirmed[0].editorSettings).toEqual(typography);
  });

  it("omits empty categories after Deselect all while keeping default empty categories as whole-category", async () => {
    const confirmed: SyncSelection[] = [];
    const emptyConnectionsCatalog: SyncSnapshotCatalog = {
      ...catalog,
      connections: [],
      hasSidebarLayout: true,
    };

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: emptyConnectionsCatalog,
      onConfirm: (selection: SyncSelection) => confirmed.push(selection),
    });
    app.mount(root);
    await nextTick();

    const confirmButton = () => Array.from(root!.querySelectorAll("button")).find((button) => button.textContent?.trim() === actionLabel)!;
    confirmButton().click();
    await nextTick();
    expect(confirmed[0].connections).toBeUndefined();

    const deselectAll = Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === "settings.syncSelectionDeselectAll")!;
    deselectAll.click();
    await nextTick();
    const workspaceSection = root.querySelectorAll("details")[5];
    workspaceSection.querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();

    confirmButton().click();
    await nextTick();
    expect(confirmed[1].connections).toEqual([]);
  });
});

it("uses the saved default when restoring encrypted secrets", async () => {
  const confirmed: SyncSelection[] = [];
  const encryptedCatalog: SyncSnapshotCatalog = {
    ...catalog,
    hasEncryptedSecrets: true,
    connectionSecrets: ["connection-1"],
  };

  root = document.createElement("div");
  document.body.append(root);
  app = createApp(CloudSyncSelectionDialog, {
    open: true,
    mode: "restore",
    catalog: encryptedCatalog,
    defaultIncludeSecrets: false,
    onConfirm: (selection: SyncSelection) => confirmed.push(selection),
  });
  app.mount(root);
  await nextTick();

  const confirmButton = Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === "settings.syncSelectionRestoreAction");
  confirmButton?.click();
  await nextTick();

  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]).toMatchObject({ includeSecrets: false, connectionSecrets: [] });
});

describe.each(["restore", "upload"] as const)("CloudSyncSelectionDialog %s category checkboxes", (mode) => {
  it.each(["connections", "tunnelProfiles"] as const)("disables the %s parent checkbox when the category is empty", async (category) => {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: { ...catalog, [category]: [] },
    });
    app.mount(root);
    await nextTick();

    const section = root.querySelectorAll("details")[category === "connections" ? 0 : 1];
    section.querySelector("summary")!.click();
    await nextTick();
    expect(section.open).toBe(true);
    const parent = section.querySelector<HTMLInputElement>("summary input")!;
    expect(parent.disabled).toBe(true);
    parent.click();
    await nextTick();
    expect(parent.checked).toBe(false);
    expect(section.textContent).toContain("0/0");
    expect(section.open).toBe(true);
  });

  it.each(["connections", "tunnelProfiles"] as const)("keeps the %s parent checkbox in sync after select-all clicks", async (category) => {
    const items = Array.from({ length: 5 }, (_, index) => ({ id: `item-${index}`, label: `Item ${index}` }));
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: { ...catalog, [category]: items },
    });
    app.mount(root);
    await nextTick();

    const section = root.querySelectorAll("details")[category === "connections" ? 0 : 1];
    section.querySelector("summary")!.click();
    await nextTick();
    expect(section.open).toBe(true);
    const parent = section.querySelector<HTMLInputElement>("summary input")!;
    const children = Array.from(section.querySelectorAll<HTMLInputElement>("label input"));
    expect(parent.checked).toBe(true);

    let clickEvent: MouseEvent | undefined;
    parent.addEventListener("click", (event) => {
      clickEvent = event;
    });
    parent.click();
    await nextTick();
    // Canceling native checkbox activation rolls back checked in browsers.
    // happy-dom does not emulate that rollback, so also inspect the event.
    expect(clickEvent?.defaultPrevented).toBe(false);
    expect(section.textContent).toContain("0/5");
    expect(parent.checked).toBe(false);
    expect(children.every((child) => !child.checked)).toBe(true);
    expect(section.open).toBe(true);

    parent.click();
    await nextTick();
    expect(section.textContent).toContain("5/5");
    expect(parent.checked).toBe(true);
    expect(children.every((child) => child.checked)).toBe(true);

    children[0].click();
    await nextTick();
    expect(section.textContent).toContain("4/5");
    expect(parent.checked).toBe(false);

    parent.click();
    await nextTick();
    expect(section.textContent).toContain("5/5");
    expect(parent.checked).toBe(true);
    expect(children.every((child) => child.checked)).toBe(true);
  });
});

describe.each(["restore", "upload"] as const)("CloudSyncSelectionDialog %s group controls", (mode) => {
  function mount(extra: Partial<SyncSnapshotCatalog> = {}, componentProps: Record<string, unknown> = {}) {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(CloudSyncSelectionDialog, {
      open: true,
      mode,
      catalog: { ...catalog, ...extra },
      ...componentProps,
    });
    app.mount(root);
    return nextTick();
  }

  function toolbarButton(label: string) {
    return Array.from(root!.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
  }

  it("starts collapsed, toggles a group via its summary, and expands/collapses all from the toolbar", async () => {
    await mount();
    const sections = Array.from(root!.querySelectorAll("details"));
    expect(sections).toHaveLength(6);
    expect(sections.every((section) => !section.open)).toBe(true);

    const summary = sections[0].querySelector("summary")!;
    summary.click();
    await nextTick();
    expect(sections[0].open).toBe(true);

    summary.click();
    await nextTick();
    expect(sections[0].open).toBe(false);

    toolbarButton("settings.syncSelectionExpandAll")?.click();
    await nextTick();
    expect(sections.every((section) => section.open)).toBe(true);

    toolbarButton("settings.syncSelectionCollapseAll")?.click();
    await nextTick();
    expect(sections.every((section) => !section.open)).toBe(true);
  });

  it("keeps the group open state when the summary checkbox is clicked", async () => {
    await mount({ tunnelProfiles: [{ id: "tunnel-1", label: "Tunnel" }] });
    const sections = Array.from(root!.querySelectorAll("details"));

    sections[1].querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();
    expect(sections[1].open).toBe(false);
    expect(sections[1].textContent).toContain("0/1");

    sections[1].querySelector("summary")!.click();
    await nextTick();
    expect(sections[1].open).toBe(true);

    sections[1].querySelector<HTMLInputElement>("summary input")!.click();
    await nextTick();
    expect(sections[1].open).toBe(true);
    expect(sections[1].textContent).toContain("1/1");
  });

  it("shows aggregate counts on group headers and updates them from the toolbar", async () => {
    await mount({
      savedSqlFolders: [{ id: "folder-1", label: "Folder" }],
      savedSqlFiles: [{ id: "sql-1", label: "Query" }],
      hasSidebarLayout: true,
      hasPinnedTreeNodeIds: true,
    });
    const sections = Array.from(root!.querySelectorAll("details"));
    expect(sections[0].querySelector("summary")!.textContent).toContain("1/1");
    expect(sections[2].querySelector("summary")!.textContent).toContain("2/2");
    expect(sections[5].querySelector("summary")!.textContent).toContain("2/2");

    toolbarButton("settings.syncSelectionDeselectAll")?.click();
    await nextTick();
    expect(sections[0].querySelector("summary")!.textContent).toContain("0/1");
    expect(sections[2].querySelector("summary")!.textContent).toContain("0/2");
    expect(sections[5].querySelector("summary")!.textContent).toContain("0/2");

    toolbarButton("settings.syncSelectionSelectAll")?.click();
    await nextTick();
    expect(sections[0].querySelector("summary")!.textContent).toContain("1/1");
    expect(sections[2].querySelector("summary")!.textContent).toContain("2/2");
    expect(sections[5].querySelector("summary")!.textContent).toContain("2/2");
  });

  it("shows an indeterminate state on group checkboxes when partially selected", async () => {
    await mount({
      connections: [
        { id: "connection-1", label: "Primary" },
        { id: "connection-2", label: "Secondary" },
      ],
      savedSqlFiles: [{ id: "sql-1", label: "Query" }],
    });
    const sections = Array.from(root!.querySelectorAll("details"));
    const connectionsMaster = sections[0].querySelector<HTMLInputElement>("summary input")!;
    expect(connectionsMaster.checked).toBe(true);
    expect(connectionsMaster.indeterminate).toBe(false);

    const children = Array.from(sections[0].querySelectorAll<HTMLInputElement>("label input"));
    children[0].click();
    await nextTick();
    expect(connectionsMaster.checked).toBe(false);
    expect(connectionsMaster.indeterminate).toBe(true);

    // The saved-sql group header checkbox covers folders and files together.
    const savedSqlMaster = sections[2].querySelector<HTMLInputElement>("summary input")!;
    expect(savedSqlMaster.checked).toBe(true);
    savedSqlMaster.click();
    await nextTick();
    expect(savedSqlMaster.checked).toBe(false);
    expect(savedSqlMaster.indeterminate).toBe(false);
    expect(sections[2].querySelector("summary")!.textContent).toContain("0/1");
    savedSqlMaster.click();
    await nextTick();
    expect(sections[2].querySelector("summary")!.textContent).toContain("1/1");
  });

  it("reflects a secrets child on the encrypted group checkbox", async () => {
    await mount({ connectionSecrets: ["connection-1"] }, { secretsPassphraseAvailable: true });
    const sections = Array.from(root!.querySelectorAll("details"));
    const secretsMaster = sections[4].querySelector<HTMLInputElement>("summary input")!;
    expect(secretsMaster.checked).toBe(false);

    const secretChild = sections[0].querySelectorAll<HTMLInputElement>("input")[2];
    expect(secretChild.disabled).toBe(false);
    secretChild.click();
    await nextTick();
    // One of two encrypted items selected shows a partial state on the group.
    expect(secretsMaster.checked).toBe(false);
    expect(secretsMaster.indeterminate).toBe(true);
    expect(secretChild.checked).toBe(true);
    expect(sections[4].querySelector("summary")!.textContent).toContain("1/2");

    secretChild.click();
    await nextTick();
    expect(secretsMaster.checked).toBe(false);
    expect(secretsMaster.indeterminate).toBe(false);
    expect(secretChild.checked).toBe(false);
  });

  it("hides unselectable secret checkboxes and shows the passphrase hint when no passphrase is available", async () => {
    await mount(
      {
        hasEncryptedSecrets: true,
        connectionSecrets: ["connection-1"],
        tunnelProfiles: [{ id: "tunnel-1", label: "Tunnel" }],
        tunnelSecrets: ["tunnel-1"],
        aiConfigs: [{ id: "ai-1", label: "AI" }],
        pluginUiStorage: [{ pluginId: "devtools", key: "devtools:favorites", pluginName: "Dev Tools" }],
      },
      { secretsPassphraseAvailable: false },
    );
    const sections = Array.from(root!.querySelectorAll("details"));
    const secretsMaster = sections[4].querySelector<HTMLInputElement>("summary input")!;

    // Nothing encrypted is pre-selected, so the group stays fully unchecked.
    expect(secretsMaster.checked).toBe(false);
    expect(secretsMaster.indeterminate).toBe(false);
    expect(sections[4].querySelector("summary")!.textContent).toContain("0/5");

    // Per-item credential rows are removed from the connection/tunnel groups; each shows the hint instead.
    expect(sections[0].querySelectorAll("input")).toHaveLength(2);
    expect(sections[0].textContent).toContain("settings.localBackupSecretsPassphraseRequiredHint");
    expect(sections[1].querySelectorAll("input")).toHaveLength(2);
    expect(sections[1].textContent).toContain("settings.localBackupSecretsPassphraseRequiredHint");

    // The encrypted group lists only the hint; clicking its master checkbox just expands the group.
    expect(sections[4].querySelectorAll("label input")).toHaveLength(0);
    expect(sections[4].textContent).toContain("settings.localBackupSecretsPassphraseRequiredHint");
    expect(sections[4].open).toBe(false);
    secretsMaster.click();
    await nextTick();
    expect(secretsMaster.checked).toBe(false);
    expect(sections[4].open).toBe(true);
  });

  it("keeps encrypted items deselected by default when no passphrase is available", async () => {
    await mount(
      {
        connectionSecrets: ["connection-1"],
        aiConfigs: [{ id: "ai-1", label: "AI" }],
        pluginUiStorage: [{ pluginId: "devtools", key: "devtools:favorites", pluginName: "Dev Tools" }],
      },
      { secretsPassphraseAvailable: false },
    );
    const secretsSummaryText = Array.from(root!.querySelectorAll("details"))[4].querySelector("summary")!.textContent;
    expect(secretsSummaryText).toContain("0/4");
  });

  it("offers aggregate credential rows inside the encrypted group", async () => {
    await mount(
      {
        connections: [
          { id: "connection-1", label: "Primary" },
          { id: "connection-2", label: "Secondary" },
        ],
        connectionSecrets: ["connection-1", "connection-2"],
        tunnelProfiles: [{ id: "tunnel-1", label: "Tunnel" }],
        tunnelSecrets: ["tunnel-1"],
      },
      { secretsPassphraseAvailable: true },
    );
    const secretsSection = Array.from(root!.querySelectorAll("details"))[4];
    const rows = Array.from(secretsSection.querySelectorAll("label"));
    const connectionRow = rows.find((label) => label.textContent?.includes("settings.syncSelectionConnectionCredentials"))!;
    const tunnelRow = rows.find((label) => label.textContent?.includes("settings.syncSelectionTunnelSecrets"))!;

    expect(connectionRow.textContent).toContain("(0/2)");
    expect(tunnelRow.textContent).toContain("(0/1)");
    // The header total equals the sum of the visible rows: sync credentials 1 + credentials 2 + tunnel 1.
    expect(secretsSection.querySelector("summary")!.textContent).toContain("0/4");

    connectionRow.querySelector("input")!.click();
    await nextTick();
    expect(connectionRow.textContent).toContain("(2/2)");
    expect(secretsSection.querySelector("summary")!.textContent).toContain("2/4");

    // The aggregate selects the same ids as the per-connection checkboxes under the connections group.
    const connectionsSection = Array.from(root!.querySelectorAll("details"))[0];
    const credentialBoxes = Array.from(connectionsSection.querySelectorAll<HTMLInputElement>("label input")).filter((_, index) => index % 2 === 1);
    expect(credentialBoxes.every((input) => input.checked)).toBe(true);

    tunnelRow.querySelector("input")!.click();
    await nextTick();
    expect(secretsSection.querySelector("summary")!.textContent).toContain("3/4");
  });

  it("drops a credential selection when its connection is deselected", async () => {
    await mount(
      {
        connections: [
          { id: "connection-1", label: "Primary" },
          { id: "connection-2", label: "Secondary" },
        ],
        connectionSecrets: ["connection-1", "connection-2"],
        selection: {
          connections: ["connection-1", "connection-2"],
          connectionSecrets: ["connection-1", "connection-2"],
          includeSecrets: true,
          syncCredentials: true,
        },
      },
      { secretsPassphraseAvailable: true },
    );
    const sections = Array.from(root!.querySelectorAll("details"));
    expect(sections[4].querySelector("summary")!.textContent).toContain("3/3");

    const connectionRow = sections[0].querySelectorAll<HTMLInputElement>("label input")[0];
    connectionRow.click();
    await nextTick();
    // Deselecting connection-1 removes its credential too, so only connection-2's remains selected.
    expect(sections[4].querySelector("summary")!.textContent).toContain("2/3");
    const credentialBoxes = Array.from(sections[0].querySelectorAll<HTMLInputElement>("label input")).filter((_, index) => index % 2 === 1);
    expect(credentialBoxes[0].checked).toBe(false);
    expect(credentialBoxes[0].disabled).toBe(true);
    expect(credentialBoxes[1].checked).toBe(true);
  });

  it("only selects credentials of still-selected owners on the aggregate row", async () => {
    await mount(
      {
        connections: [
          { id: "connection-1", label: "Primary" },
          { id: "connection-2", label: "Secondary" },
        ],
        connectionSecrets: ["connection-1", "connection-2"],
        tunnelProfiles: [{ id: "tunnel-1", label: "Tunnel" }],
        tunnelSecrets: ["tunnel-1"],
        selection: { connections: ["connection-2"] },
      },
      { secretsPassphraseAvailable: true },
    );
    const secretsSection = Array.from(root!.querySelectorAll("details"))[4];
    const rows = Array.from(secretsSection.querySelectorAll("label"));
    const connectionRow = rows.find((label) => label.textContent?.includes("settings.syncSelectionConnectionCredentials"))!;
    expect(connectionRow.textContent).toContain("(0/2)");

    connectionRow.querySelector("input")!.click();
    await nextTick();
    // connection-1 is deselected, so its credential cannot be aggregated in even though the
    // catalog lists it; only connection-2's credential is selected.
    expect(connectionRow.textContent).toContain("(1/2)");
    expect(secretsSection.querySelector("summary")!.textContent).toContain("1/4");
  });

  it("disables the confirm action while nothing is selected", async () => {
    await mount();
    const actionKey = mode === "restore" ? "settings.syncSelectionRestoreAction" : "settings.syncSelectionUploadAction";
    const confirm = () => toolbarButton(actionKey) as HTMLButtonElement;
    expect(confirm()?.disabled).toBe(false);

    toolbarButton("settings.syncSelectionDeselectAll")?.click();
    await nextTick();
    expect(confirm()?.disabled).toBe(true);

    toolbarButton("settings.syncSelectionSelectAll")?.click();
    await nextTick();
    expect(confirm()?.disabled).toBe(false);
  });

  it("keeps the encrypted group checkbox linked to its items", async () => {
    await mount({ aiConfigs: [{ id: "ai-1", label: "AI" }] }, { secretsPassphraseAvailable: true });
    const sections = Array.from(root!.querySelectorAll("details"));
    const secretsMaster = sections[4].querySelector<HTMLInputElement>("summary input")!;
    const summaryText = () => sections[4].querySelector("summary")!.textContent;

    toolbarButton("settings.syncSelectionDeselectAll")?.click();
    await nextTick();
    expect(secretsMaster.checked).toBe(false);
    expect(secretsMaster.indeterminate).toBe(false);
    expect(summaryText()).toContain("0/2");

    // Checking one child turns the group on with an indeterminate state.
    sections[4].querySelectorAll<HTMLInputElement>("label input")[0].click();
    await nextTick();
    expect(secretsMaster.checked).toBe(false);
    expect(secretsMaster.indeterminate).toBe(true);
    expect(summaryText()).toContain("1/2");

    // Checking the group selects every child; unchecking clears them all.
    secretsMaster.click();
    await nextTick();
    expect(secretsMaster.checked).toBe(true);
    expect(summaryText()).toContain("2/2");

    secretsMaster.click();
    await nextTick();
    expect(secretsMaster.checked).toBe(false);
    expect(summaryText()).toContain("0/2");
  });

  it("groups plugin data under per-plugin checkboxes", async () => {
    await mount(
      {
        pluginUiStorage: [
          { pluginId: "devtools", key: "devtools:favorites", pluginName: "Dev Tools" },
          { pluginId: "devtools", key: "devtools:recent", pluginName: "Dev Tools" },
          { pluginId: "other", key: "other:flag" },
        ],
      },
      { secretsPassphraseAvailable: true },
    );
    const secretsSection = Array.from(root!.querySelectorAll("details"))[4];
    const headerLabel = Array.from(secretsSection.querySelectorAll("label")).find((label) => label.textContent?.includes("Dev Tools"))!;
    const groupDiv = headerLabel.parentElement!;
    const [groupBox, favoritesBox] = Array.from(groupDiv.querySelectorAll("input"));
    const headerText = () => headerLabel.textContent;

    expect(headerText()).toContain("Dev Tools (2/2)");
    expect(groupBox.checked).toBe(true);

    // Unchecking one child leaves the plugin box in an indeterminate state.
    favoritesBox.click();
    await nextTick();
    expect(groupBox.checked).toBe(false);
    expect(groupBox.indeterminate).toBe(true);
    expect(headerText()).toContain("Dev Tools (1/2)");

    // Checking the plugin box selects all its items; unchecking clears them.
    groupBox.click();
    await nextTick();
    expect(headerText()).toContain("Dev Tools (2/2)");
    groupBox.click();
    await nextTick();
    expect(headerText()).toContain("Dev Tools (0/2)");
    expect(groupBox.checked).toBe(false);
    expect(groupBox.indeterminate).toBe(false);
  });

  it("does not count saved secret ids that are missing from the catalog", async () => {
    // The export catalog lists every connection as secret-eligible, but the snapshot only carries
    // secrets that were actually stored, so a saved selection can keep ids that are not restorable.
    await mount(
      {
        connectionSecrets: ["connection-1"],
        selection: { connectionSecrets: ["connection-1", "gone-connection"], includeSecrets: true },
      },
      { secretsPassphraseAvailable: true },
    );
    const summary = Array.from(root!.querySelectorAll("details"))[4].querySelector("summary")!;
    expect(summary.textContent).toContain("1/2");
    expect(summary.textContent).not.toContain("2/2");
  });
});
