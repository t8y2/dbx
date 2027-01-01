import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { OpenTabsStatePayload } from "@/lib/app/openTabsPersistence";
import { notifyTabWindowsChanged } from "@/lib/tabs/tabWindowTransfer";

export interface WorkspaceWindowSnapshot {
  kind: "workspace-window";
  key: string;
  windowLabel: string;
  payload: OpenTabsStatePayload;
  position?: { x: number; y: number };
  size?: { width: number; height: number };
  maximized?: boolean;
}

export async function listWorkspaceWindows(): Promise<WorkspaceWindowSnapshot[]> {
  if (!isTauriRuntime()) return [];
  // The backend filters by its own build namespace (`cfg!(debug_assertions)`);
  // the Vite build mode is not a reliable proxy for it under `tauri build --debug`.
  return invoke<WorkspaceWindowSnapshot[]>("list_workspace_window_snapshots");
}

export async function loadWorkspaceWindow(): Promise<OpenTabsStatePayload | null> {
  return invoke<OpenTabsStatePayload | null>("load_workspace_window_snapshot");
}

export async function saveWorkspaceWindow(payload: OpenTabsStatePayload): Promise<void> {
  const window = getCurrentWindow();
  let position: { x: number; y: number } | undefined;
  let size: { width: number; height: number } | undefined;
  let maximized: boolean | undefined;
  try {
    const [outerPosition, innerSize, scale, isMaximized] = await Promise.all([window.outerPosition(), window.innerSize(), window.scaleFactor(), window.isMaximized()]);
    position = { x: outerPosition.x / scale, y: outerPosition.y / scale };
    size = { width: innerSize.width / scale, height: innerSize.height / scale };
    maximized = isMaximized;
  } catch {
    // Editor contents remain durable even if a window manager cannot report geometry.
  }
  // The backend owns the snapshot key namespace; deriving a tab id here from
  // `import.meta.env.DEV` would let the frontend and Rust build modes disagree.
  await invoke("save_workspace_window_snapshot", { payload, position, size, maximized });
}

export async function restoreWorkspaceWindows(): Promise<void> {
  if (!isTauriRuntime() || getCurrentWindow().label !== "main") return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  for (const snapshot of await listWorkspaceWindows()) {
    if (!snapshot.windowLabel.startsWith("dbx-tab-") || snapshot.windowLabel.startsWith("dbx-tab-drag-preview") || !snapshot.payload.tabs.length) continue;
    if (await WebviewWindow.getByLabel(snapshot.windowLabel)) continue;
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ dbxWorkspaceWindow: snapshot.windowLabel }).toString();
    url.hash = "";
    const child = new WebviewWindow(snapshot.windowLabel, {
      url: url.toString(),
      title: "DBX",
      width: snapshot.size?.width ?? 1200,
      height: snapshot.size?.height ?? 800,
      minWidth: 760,
      minHeight: 600,
      decorations: !navigator.userAgent.toLowerCase().includes("windows"),
      titleBarStyle: "overlay",
      hiddenTitle: true,
      ...snapshot.position,
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Window restore timed out: ${snapshot.windowLabel}`)), 10_000);
      void child.once("tauri://created", () => {
        clearTimeout(timeout);
        void notifyTabWindowsChanged(snapshot.windowLabel).catch(() => {});
        if (snapshot.maximized) void child.maximize().catch(() => {});
        resolve();
      });
      void child.once("tauri://error", (error) => {
        clearTimeout(timeout);
        reject(new Error(`Window restore failed: ${snapshot.windowLabel}: ${String(error.payload)}`));
      });
    });
  }
}
