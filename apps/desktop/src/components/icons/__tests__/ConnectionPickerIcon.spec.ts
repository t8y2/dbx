// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import ConnectionPickerIcon from "../ConnectionPickerIcon.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";

let app: App | undefined;
let host: HTMLElement | undefined;

function mountPicker(style: "badge" | "classic", dbType = "oceanbase") {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore(pinia).editorSettings.sidebarConnectionIconStyle = style;
  useConnectionStore(pinia).connectedIds.add("oceanbase");
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(ConnectionPickerIcon, { connection: { id: "oceanbase", name: "oceanbase", db_type: dbType } as ConnectionConfig, class: "h-3.5 w-3.5 shrink-0" }),
  });
  app.use(pinia);
  app.mount(host);
  return host.firstElementChild as HTMLElement;
}

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

describe("ConnectionPickerIcon", () => {
  it("keeps a caller-sized wrapper around the sidebar badge icon", () => {
    const root = mountPicker("badge");

    expect(root.tagName).toBe("SPAN");
    expect(root.classList.contains("inline-flex")).toBe(true);
    expect(root.classList.contains("h-3.5")).toBe(true);
    expect(root.classList.contains("w-3.5")).toBe(true);
    expect(root.classList.contains("connection-badge")).toBe(false);

    const badge = root.querySelector<HTMLElement>(":scope > .connection-badge");
    expect(badge).not.toBeNull();
    expect(badge?.classList.contains("size-full")).toBe(true);
  });

  it("keeps the same wrapper contract for classic connection icons", () => {
    const root = mountPicker("classic");

    expect(root.tagName).toBe("SPAN");
    expect(root.classList.contains("inline-flex")).toBe(true);
    expect(root.classList.contains("h-3.5")).toBe(true);
    expect(root.classList.contains("w-3.5")).toBe(true);
    const icon = root.querySelector<HTMLElement>(":scope > img.database-logo");
    expect(icon).not.toBeNull();
    expect(icon?.classList.contains("size-full")).toBe(true);
  });
});
