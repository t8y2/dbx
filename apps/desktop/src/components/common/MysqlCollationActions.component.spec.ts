// @vitest-environment happy-dom
import { createApp, h, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { executeQuery, executeInManualTransaction } from "@/lib/backend/api";
import type { QueryResult } from "@/types/database";
import en from "@/i18n/locales/en";
import MysqlCollationActions from "./MysqlCollationActions.vue";

vi.mock("@/lib/backend/api", () => ({ executeQuery: vi.fn(), executeInManualTransaction: vi.fn() }));

let app: App;
const sql = "SELECT @@session.character_set_connection, @@session.collation_connection";
const result = { rows: [["utf8mb4", "utf8mb4_0900_ai_ci"]] } as QueryResult;

function mount(txnSessionId?: string, canEditParameters = true) {
  const target = ref({ connectionId: "mysql-1", database: "demo", clientSessionId: "tab-1", txnSessionId });
  const edit = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(MysqlCollationActions, { target: target.value, canEditParameters, onEditParameters: edit }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  const [view, parameters] = host.querySelectorAll("button");
  return { view, parameters, edit, target };
}

afterEach(() => {
  app.unmount();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

it("reads the current tab only on demand and edits the source connection", async () => {
  vi.mocked(executeQuery).mockResolvedValue(result);
  const { view, parameters, edit } = mount();
  expect(executeQuery).not.toHaveBeenCalled();
  parameters.click();
  expect(edit).toHaveBeenCalledWith("mysql-1");
  view.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("utf8mb4_0900_ai_ci"));
  expect(executeQuery).toHaveBeenCalledWith("mysql-1", "demo", sql, undefined, undefined, { clientSessionId: "tab-1", maxRows: 1 });
  expect(executeInManualTransaction).not.toHaveBeenCalled();
});

it("uses the existing manual transaction and displays a failed diagnostic without retrying", async () => {
  vi.mocked(executeInManualTransaction).mockRejectedValue(new Error("Session expired"));
  mount("txn-1").view.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Session expired"));
  expect(executeInManualTransaction).toHaveBeenCalledWith("txn-1", sql, "demo", undefined, 1);
  expect(executeQuery).not.toHaveBeenCalled();
});

it("hides the parameter editor entry when the connection has no charset parameter", () => {
  const { view, parameters } = mount(undefined, false);
  expect(view).toBeInstanceOf(HTMLButtonElement);
  expect(parameters).toBeUndefined();
});

it("discards stale responses after switching targets", async () => {
  let resolve!: (result: QueryResult) => void;
  vi.mocked(executeQuery)
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce({ rows: [["utf8mb3", "utf8mb3_general_ci"]] } as QueryResult);
  const { view, target } = mount();
  view.click();
  await vi.waitFor(() => expect(executeQuery).toHaveBeenCalledOnce());
  target.value = { ...target.value, connectionId: "mysql-2" };
  await vi.waitFor(() => expect(view.getAttribute("aria-expanded")).toBe("false"));
  view.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("utf8mb3_general_ci"));
  resolve(result);
  await Promise.resolve();
  expect(document.body.textContent).not.toContain("utf8mb4_0900_ai_ci");
});
