// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n, { currentLocale, previewLocale } from "@/i18n";
import { executeQuery } from "@/lib/backend/api";
import { loadOracleSecurity } from "@/lib/database/oracleSecurity";
import type { QueryResult } from "@/types/database";
import OracleSecurityDetails from "../OracleSecurityDetails.vue";

vi.mock("@/lib/backend/api", () => ({ executeQuery: vi.fn() }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (text: string) => text }) }));

const result = (columns: string[], rows: unknown[][]): QueryResult => ({ columns, rows, affected_rows: 0, execution_time_ms: 1 });
const quotas = result(
  ["TABLESPACE_NAME", "USED_BYTES", "MAX_BYTES"],
  [
    ["TEST_DATA", "9007199254740993", "-1"],
    ["FULL", "0", "0"],
    ["HIDDEN", "1", null],
  ],
);

async function mount() {
  const snapshot = await loadOracleSecurity(async (sql) => {
    if (sql.includes("FROM DUAL")) return result(["USERNAME"], [["Reader"]]);
    if (sql.includes("FROM DBA_USERS"))
      return result(
        ["USERNAME", "DEFAULT_TABLESPACE", "TEMPORARY_TABLESPACE"],
        [
          ["Reader", "DEFAULT_A", "TEMP_A"],
          ["READER", "DEFAULT_B", "TEMP_B"],
        ],
      );
    if (sql.includes("FROM DBA_ROLES")) return result(["ROLE"], [["VIEWER"]]);
    return result([], []);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const principal = ref("Reader");
  const connection = ref<string | undefined>("ora");
  const app = createApp(() => h(OracleSecurityDetails, { snapshot, principal: principal.value, quotaConnectionId: connection.value })).use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.resetAllMocks();
  });
  return { host, principal, connection, button: () => host.querySelector<HTMLButtonElement>("[data-read-quotas]") };
}

it("uses the selected user's metadata and reads explicit quotas only on demand", async () => {
  vi.mocked(executeQuery).mockResolvedValue(quotas);
  const { host, principal, button } = await mount();
  expect(host.textContent).toContain("DEFAULT_A");
  expect(host.textContent).toContain("TEMP_A");
  expect(executeQuery).not.toHaveBeenCalled();
  button()!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("9007199254740993"));
  expect(executeQuery).toHaveBeenCalledOnce();
  expect(vi.mocked(executeQuery).mock.calls[0][2]).toContain("WHERE USERNAME = 'Reader'");
  expect([...host.querySelectorAll("[data-user-quotas] tbody tr")][1].textContent).toBe("FULL00");
  principal.value = "READER";
  await nextTick();
  expect(host.textContent).toContain("DEFAULT_B");
  expect(host.textContent).not.toContain("TEST_DATA");
  principal.value = "VIEWER";
  await nextTick();
  expect(button()).toBeNull();
});

it("localizes explicit quota limits without changing the SQL privilege name or reloading quotas", async () => {
  const originalLocale = currentLocale();
  onTestFinished(() => previewLocale(originalLocale));
  vi.mocked(executeQuery).mockResolvedValue(quotas);
  const { host, button } = await mount();
  button()!.click();
  await vi.waitFor(() => expect(host.querySelector("[data-user-quotas]")).not.toBeNull());
  for (const [locale, unlimited, unknown] of [
    ["zh-CN", "不限", "不可见"],
    ["en", "Unlimited", "Unavailable"],
  ] as const) {
    await previewLocale(locale);
    await nextTick();
    const limits = [...host.querySelectorAll("[data-user-quotas] tbody td:last-child")].map((cell) => cell.textContent);
    expect(limits).toEqual([unlimited, "0", unknown]);
    expect(host.querySelector("[data-user-tablespaces] p")?.textContent).toContain("UNLIMITED TABLESPACE");
  }
  expect(executeQuery).toHaveBeenCalledOnce();
});

it("ignores a late response after a connection change and never queries for an unsupported driver", async () => {
  const pending = Promise.withResolvers<QueryResult>();
  vi.mocked(executeQuery).mockReturnValueOnce(pending.promise);
  const { host, connection, button } = await mount();
  button()!.click();
  connection.value = undefined;
  await nextTick();
  pending.resolve(quotas);
  await pending.promise;
  await nextTick();
  expect(button()).toBeNull();
  expect(host.textContent).not.toContain("TEST_DATA");
  expect(executeQuery).toHaveBeenCalledOnce();
});

it("does not query the self view after switching to another account", async () => {
  const pending = Promise.withResolvers<QueryResult>();
  vi.mocked(executeQuery).mockReturnValueOnce(pending.promise);
  const { principal, button } = await mount();
  button()!.click();
  principal.value = "READER";
  await nextTick();
  pending.reject(new Error("ORA-01031: insufficient privileges"));
  await pending.promise.catch(() => undefined);
  await nextTick();
  expect(executeQuery).toHaveBeenCalledOnce();
  expect(button()?.disabled).toBe(false);
});
