import { escapeHtml } from "@/lib/sql/sqlHighlighter";
import type { QueryResult } from "@/types/database";
import type { DataGridTypeVisualKind } from "./dataGridColumnType";
import { measureResultColumn, type sampleResultColumns } from "./resultColumnStatistics";

export function buildResultQualityHtml(result: QueryResult, sample: ReturnType<typeof sampleResultColumns>, kinds: DataGridTypeVisualKind[], locale: string, t: (key: string, params?: Record<string, number>) => string, now = new Date(), sourceName?: string) {
  const title = escapeHtml(t("grid.resultQualityReport") + (sourceName ? " · " + sourceName : ""));
  const scope = escapeHtml(t("grid.resultStatisticsScope", { total: result.rows.length, count: sample.count }));
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const headers = ["#", t("grid.columnName"), t("grid.columnType"), t("grid.resultStatisticsFill"), "NULL", t("grid.emptyStringValue"), t("grid.resultStatisticsDistinct"), t("grid.resultStatisticsRepeated")];
  const count = (n: number) => (n ? `<mark>${n}</mark>` : "0");
  // 只输出聚合计数，原始高频值、极值以及可能包含枚举值的完整类型留在应用内。
  const rows = sample.columns.map(({ index, name, filled }) => {
    const kind = kinds[index] ?? "unknown";
    const { distinct, empty } = measureResultColumn(result.rows, sample.count, index);
    const rate = sample.count ? filled / sample.count : 0;
    return `<tr><td>${index + 1}</td><th scope="row">${escapeHtml(name)}</th><td>${escapeHtml(kind)}</td>
<td><meter value="${rate}"></meter> ${percent.format(rate)}</td><td>${count(sample.count - filled)}</td><td>${count(empty)}</td>
<td>${distinct === 1 ? "<mark>1</mark>" : distinct}</td><td>${count(filled - distinct)}</td></tr>`;
  });
  return `<!doctype html>
<html lang="${escapeHtml(locale)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:4vw;color:#172b40}h1{font-size:24px;margin:0}
p{color:#47596c}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
td,th{padding:.65em .8em;text-align:right;border-bottom:1px solid #d3dce5}
thead{background:#173454;color:white}th:nth-child(2),td:nth-child(3){text-align:left;overflow-wrap:anywhere}
meter{accent-color:#15765d;width:5em;vertical-align:middle}mark{background:#ffedbf;color:#743800;padding:.1em .4em;border-radius:4px}
</style></head><body><h1>${title}</h1><time datetime="${now.toISOString()}">${escapeHtml(now.toLocaleString(locale))}</time><p>${scope}</p>
<table><thead><tr>${headers.map((text) => `<th scope="col">${escapeHtml(text)}</th>`).join("")}</tr></thead>
<tbody>${rows.join("\n")}</tbody></table></body></html>`;
}
