// @vitest-environment happy-dom
import { DOMParser } from "@xmldom/xmldom";
import { createApp, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zhCN from "@/i18n/locales/zh-CN";
import { parseExplainResult } from "@/lib/diagram/explainPlan";
import type { QueryResult } from "@/types/database";
import ExplainPlanDiagram from "../ExplainPlanDiagram.vue";

const zhExplain = (zhCN as { explain: Record<string, string> }).explain;

function sqlServerPlan(operator: string, actual: boolean): string {
  const runtime = actual ? '<RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" ActualElapsedms="0" ActualCPUms="0" /></RunTimeInformation>' : "";
  return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan">
    <BatchSequence><Batch><Statements><StmtSimple><QueryPlan>
      <RelOp NodeId="1" PhysicalOp="${operator}" LogicalOp="${operator}" EstimateRows="1" EstimatedRowsRead="1" EstimatedTotalSubtreeCost="0.0032831" AvgRowSize="8">
        <IndexScan>
          <Object Database="[dbx_explain_plan_test]" Schema="[dbo]" Table="[dtb_proProduct]" Index="[PK_dtb_proProduct]" />
        </IndexScan>
        ${runtime}
      </RelOp>
    </QueryPlan></StmtSimple></Statements></Batch></BatchSequence>
  </ShowPlanXML>`;
}

function planResult(operator: string, actual: boolean): QueryResult {
  return {
    columns: ["Microsoft SQL Server 2005 XML Showplan"],
    rows: [[sqlServerPlan(operator, actual)]],
    affected_rows: 0,
    execution_time_ms: 1,
  };
}

let app: App | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal("DOMParser", DOMParser);
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
});

async function mountPlan(operator: string, actual = false) {
  const plan = parseExplainResult("sqlserver", planResult(operator, actual));
  app = createApp(ExplainPlanDiagram, { nodes: plan.nodes });
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": { explain: zhExplain } } }));
  app.mount(host!);
  await nextTick();
  return { plan, inspector: host!.querySelector("aside")! };
}

describe("ExplainPlanDiagram SQL Server operator labels", () => {
  it.each([
    { actual: false, label: "estimated" },
    { actual: true, label: "actual" },
  ])("shows Clustered Index Seek as a seek in the $label plan inspector", async ({ actual }) => {
    const { plan, inspector } = await mountPlan("Clustered Index Seek", actual);

    expect(plan.nodes[0]).toMatchObject({
      nodeType: "Clustered Index Seek",
      relation: "dbo.dtb_proProduct",
      index: "PK_dtb_proProduct",
    });
    expect(plan.nodes[0].details.includes("Actual Rows: 1")).toBe(actual);
    expect(host!.querySelector("[data-plan-node]")!.textContent).toContain("Clustered Index Seek");
    expect(inspector.textContent).toContain("Clustered Index Seek");
    expect(inspector.textContent).not.toContain("索引扫描");
    if (actual) {
      expect(inspector.textContent).toContain("Actual Rows");
      expect(inspector.textContent).toContain("实际行数");
    } else {
      expect(inspector.textContent).not.toContain("Actual Rows");
    }
  });

  it.each([
    ["Clustered Index Seek", true],
    ["Index Seek", true],
    ["Clustered Index Scan", false],
    ["Index Scan", false],
  ] as const)("keeps the engine operator %s beside its category icon", async (operator, seek) => {
    const { inspector } = await mountPlan(operator);

    expect(inspector.textContent).toContain(operator);
    if (seek) expect(inspector.textContent).not.toContain("索引扫描");
    expect(inspector.querySelector("svg")).not.toBeNull();
  });
});
