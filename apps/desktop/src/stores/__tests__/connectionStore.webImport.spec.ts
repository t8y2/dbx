// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useConnectionStore } from "@/stores/connectionStore";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("browser connection import", () => {
  it.each([
    ["dbx", ".json"],
    ["navicat", ".ncx,.xml"],
    ["rdm", ".json"],
    ["dbeaver", ".json"],
    ["datagrip", ".xml"],
    ["sqlark", ".zip,.xml"],
    ["another-redis", ".ano"],
  ] as const)("opens %s before yielding the user gesture and handles cancel", async (source, accept) => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const pending = useConnectionStore().readImportFile(source);
    // WebKitGTK can discard a picker opened after an async module load.
    expect(click).toHaveBeenCalledTimes(1);
    const input = click.mock.instances[0];
    expect(input.accept).toBe(accept);
    expect(input.isConnected).toBe(true);
    expect(input.multiple).toBe(source === "datagrip" || source === "dbeaver");
    input.dispatchEvent(new Event("cancel"));
    expect(await pending).toBeNull();
    expect(input.isConnected).toBe(false);
  });

  it("releases a picker when WebKit omits the cancel event and a new import starts", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const store = useConnectionStore();
    const first = store.readImportFile("dbx");
    const second = store.readImportFile("dbx");
    expect(click.mock.instances[0].isConnected).toBe(false);
    expect(click.mock.instances[1].isConnected).toBe(true);
    click.mock.instances[1].dispatchEvent(new Event("cancel"));
    expect(await Promise.all([first, second])).toEqual([null, null]);
  });

  it("keeps the encrypted file input mounted while browsing, then opens the decryption flow", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const pending = useConnectionStore().readImportFile("dbx");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).toBe(click.mock.instances[0]);
    const content = JSON.stringify({ format: "dbx-encrypted", version: 1, salt: "salt", iv: "iv", data: "ciphertext" });
    Object.defineProperty(input, "files", { value: [new File([content], "dbx.json")] });
    input.dispatchEvent(new Event("change"));
    expect(await pending).toEqual({ content, encrypted: true });
    expect(input.isConnected).toBe(false);
  });

  it("decodes the selected file on the first attempt", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const pending = useConnectionStore().readImportFile("dbx");
    const input = click.mock.instances[0];
    const text = '[{"name":"测试连接"}]';
    Object.defineProperty(input, "files", { value: [new File([text], "dbx.json")] });
    input.dispatchEvent(new Event("change"));
    expect(await pending).toEqual({ content: text, encrypted: false });
  });
});
