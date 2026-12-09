// @vitest-environment happy-dom

import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { describe, expect, it } from "vitest";
import ExplainPlanViewer from "../ExplainPlanViewer.vue";
import { parseOracleExplainText } from "@/lib/diagram/explainPlan";
import { oraclePlanEstimatedTime, oraclePlanLongTimeThreshold } from "@/lib/diagram/oraclePlanPresentation";

const plan = parseOracleExplainText(
  [
    "| Id | Operation                          | Name        | Rows | Time     |",
    "|  0 | SELECT STATEMENT                   |             |   10 | 00:00:08 |",
    "|  1 |  TABLE ACCESS FULL                 | ORDERS      |  900 | 00:00:06 |",
    "|  2 |  TABLE ACCESS BY INDEX ROWID       | CUSTOMERS   |   10 | 00:00:01 |",
    "|  3 |   INDEX RANGE SCAN                 | CUSTOMERS_I |   10 |          |",
  ].join("\n"),
);

describe("Oracle execution plan tree and summary", () => {
  it("differentiates access methods and emphasizes long estimates in both views", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(ExplainPlanViewer, { plan, defaultView: "tree" });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
    app.mount(host);
    try {
      const element = (label: string) => [...host.querySelectorAll("span")].find((span) => span.textContent?.trim() === label);
      expect(element("TABLE ACCESS FULL")?.className).toContain("bg-amber");
      expect(element("TABLE ACCESS BY INDEX ROWID")?.className).toContain("bg-teal");
      expect(element("INDEX RANGE SCAN")?.className).toContain("bg-emerald");
      expect(element("00:00:06")?.className).toContain("bg-red");
      expect(element("00:00:01")?.className).not.toContain("bg-red");
      [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("explain.summary"))!.click();
      await nextTick();
      const rows = [...host.querySelectorAll<HTMLTableRowElement>("tbody tr")];
      expect(rows[1].cells[0].firstElementChild?.className).toContain("bg-amber");
      expect(rows[1].cells[5].textContent?.trim()).toBe("00:00:06");
      expect(rows[1].cells[5].firstElementChild?.className).toContain("bg-red");
      expect(rows[2].cells[5].textContent?.trim()).toBe("00:00:01");
      expect(rows[3].cells[5].textContent?.trim()).toBe("-");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("does not parse invalid estimates or mark short plans as slow", () => {
    const example = { ...plan.nodes[0], details: ["Time: unknown", "Time: 00:12:99"] };
    expect(oraclePlanEstimatedTime(example)).toBeUndefined();
    expect(oraclePlanLongTimeThreshold([example])).toBe(2);
    expect(oraclePlanEstimatedTime({ ...example, details: ["Time: 2:01:01.5"] })).toEqual({ label: "2:01:01.5", seconds: 7261.5 });
  });
});
