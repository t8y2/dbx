import { watch } from "vue";

export function normalizeMainWindowTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  return Array.from(value.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, " ").trim())
    .slice(0, 96)
    .join("");
}

export function followMainWindowTitle(mainDesktop: boolean, read: () => string, setTitle: (title: string) => Promise<void>) {
  if (!mainDesktop) return;
  let pending = Promise.resolve();
  return watch(
    () => normalizeMainWindowTitle(read()) || "DBX",
    (title) => {
      pending = pending.then(() => setTitle(title)).catch((error) => console.error("Failed to update main window title", error));
    },
    { immediate: true },
  );
}
