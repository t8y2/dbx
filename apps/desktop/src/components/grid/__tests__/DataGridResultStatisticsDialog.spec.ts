// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import { saveTextFile } from "@/lib/export/saveTextFile";
import DataGridResultStatisticsDialog from "../DataGridResultStatisticsDialog.vue";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/export/saveTextFile", async (load) => ({ ...(await load<typeof import("@/lib/export/saveTextFile")>()), saveTextFile: vi.fn() }));

it("saves only included fields, escapes the source name, and stays usable on cancel and failure", async () => {
  const result: QueryResult = { columns: ["id", "hidden_field", "masked_field"], rows: [[7, "private", "secret"]], execution_time_ms: 0, affected_rows: 0, has_more: false };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(DataGridResultStatisticsDialog, { open: true, result, sourceName: "app.orders/<i>", columnIndexes: [0], columnTypes: ["int", "text", "text"], columnKinds: ["integer", "string", "string"] }));
  app.use(i18n);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.clearAllMocks();
  });
  app.mount(host);
  const button = await vi.waitFor(() => {
    const save = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes("(HTML)"));
    expect(save).toBeTruthy();
    return save!;
  });
  vi.mocked(saveTextFile).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("disk full"));
  button.click();
  await vi.waitFor(() => expect(saveTextFile).toHaveBeenCalledOnce());
  await nextTick();
  expect(toast).not.toHaveBeenCalled();
  expect(button.disabled).toBe(false);
  const [html, file] = vi.mocked(saveTextFile).mock.calls[0]!;
  expect(file).toMatch(/^app\.orders__i-data-quality-\d{12}\.html$/);
  expect(html).toContain("app.orders/&lt;i&gt;");
  expect(html).toMatch(/<time datetime="\d{4}-\d{2}-\d{2}T/);
  expect(html).not.toMatch(/private|secret|hidden_field|masked_field/);
  button.click();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("disk full"), 5000));
  expect(button.disabled).toBe(false);
});
