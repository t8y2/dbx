import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { uuid } from "@/lib/common/utils";
import { buildExplainSql, parseExplainResult, parseDamengExplainText, parseOracleExplainText, parseDb2ExplainText, sqlServerExplainResult, type BuildExplainSqlResult, type ExplainPlanDatabaseType } from "@/lib/diagram/explainPlan";
import { mysqlExplainCompatibilityHint } from "@/lib/diagram/mysqlExplainCompatibility";
import type { Ref } from "vue";
import type { DatabaseType, QueryTab, QueryResult } from "@/types/database";
import { assertUpdateAllowsInteraction } from "@/lib/app/updatePreparation";
import { useSettingsStore } from "@/stores/settingsStore";
import { formatError } from "@/lib/backend/errorUtils";
import { markQueryResultRowsRaw } from "@/lib/query/results/resultPayload";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import i18n from "@/i18n";

interface ExplainContext {
  tabs: Ref<QueryTab[]>;
  waitForTabSessionReset: (tabId: string) => Promise<void>;
  tabClientSessionId: (tab: QueryTab, suffix: "explain") => string;
  queryExecutionSchemaForTab: (tab: QueryTab) => string | undefined;
  closeClientSessionId: (connectionId: string, database: string, clientSessionId: string, catalog: string | undefined, context: Record<string, unknown>) => Promise<void>;
}

export function createExplainExecution({ tabs, waitForTabSessionReset, tabClientSessionId, queryExecutionSchemaForTab, closeClientSessionId }: ExplainContext) {
  function clearExplain(tab: QueryTab) {
    tab.explainPlan = undefined;
    tab.explainTableResult = undefined;
    tab.explainError = undefined;
    tab.explainTableError = undefined;
    tab.explainSql = undefined;
    tab.explainTableSql = undefined;
    tab.lastExplainedSql = undefined;
    tab.isExplaining = false;
    tab.explainExecutionId = undefined;
    tab.explainClientSessionId = undefined;
  }

  async function explainTabSql(id: string, sql: string, databaseType?: DatabaseType, explainMode?: string) {
    assertUpdateAllowsInteraction();
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || (tab.queryCreation && tab.queryCreation.selected === undefined)) return { ok: false as const, reason: "empty" as const };
    // Plan capture and cleanup always belong to the same physical target,
    // even if the editor was rebound while a driver request was pending.
    const { connectionId, database, catalog, schema } = tab;
    const executionSchema = queryExecutionSchemaForTab(tab);
    const conn = useConnectionStore().getConfig(connectionId);
    const queryTimeoutSecs = queryTimeoutSecsForConnection(conn, useSettingsStore().editorSettings.globalQueryTimeoutSecs);
    const executionId = uuid();
    const isCurrent = () => tabs.value.find((item) => item.id === id) === tab && tab.explainExecutionId === executionId;

    const finish = () => {
      if (!isCurrent()) return;
      tab.isExplaining = false;
      tab.explainExecutionId = undefined;
    };
    tab.isExplaining = true;
    tab.explainExecutionId = executionId;
    tab.explainPlan = undefined;
    tab.explainTableResult = undefined;
    tab.explainError = undefined;
    tab.explainTableError = undefined;
    tab.explainSql = undefined;
    tab.explainTableSql = undefined;
    tab.lastExplainedSql = sql;

    const handleBuildError = (error: unknown): never => {
      if (isCurrent()) {
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = formatError(error);
      }
      throw error;
    };

    try {
      await waitForTabSessionReset(id);
    } catch (e: any) {
      // Do not start an explain with a session whose schema reset did not complete.
      const reason = String(e?.message || e);
      if (isCurrent()) {
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = reason;
      }
      return { ok: false as const, reason };
    }

    if (!isCurrent()) return { ok: true as const, sql: "" };

    // DB2 writes Explain tables on an isolated backend session and returns native JSON.
    if (databaseType === "db2") {
      let explainSql = sql;
      try {
        const built = await buildExplainSql(databaseType, sql);
        if (!isCurrent()) return built;
        if (!built.ok) {
          tab.explainError = built.reason;
          return built;
        }
        explainSql = built.sql;
        tab.explainSql = explainSql;
        // Always request an estimate, even if an unrelated UI supplies autotrace.
        const planText = await api.getExplainInfo(connectionId, database, schema, sql, "explain", executionId, queryTimeoutSecs);
        if (isCurrent()) {
          if (typeof planText === "string" && planText.trim()) tab.explainPlan = parseDb2ExplainText(planText);
          else tab.explainError = "No explain plan returned";
        }
      } catch (error) {
        if (isCurrent()) {
          tab.explainPlan = undefined;
          tab.explainError = formatError(error);
        }
      } finally {
        finish();
      }
      return { ok: true as const, sql: explainSql };
    }

    // DM and Oracle agents expose native text plans. DM also supports autotrace.
    if (databaseType === "dameng" || databaseType === "oracle") {
      let explainSql = sql;
      if (databaseType === "oracle") {
        const built = await buildExplainSql(databaseType, sql).catch(handleBuildError);
        if (!isCurrent()) return built;
        if (!built.ok) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          tab.explainPlan = undefined;
          tab.explainError = built.reason;
          return built;
        }
        explainSql = built.sql;
      }

      // Autotrace executes the SQL, so keep its stricter safety check.
      if (databaseType === "dameng" && explainMode === "autotrace") {
        const DANGER_RE = /^\s*(DROP|DELETE|TRUNCATE|ALTER|UPDATE|MERGE|REPLACE)\b/i;
        const cleaned = sql
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/--.*$/gm, " ")
          .replace(/#.*$/gm, " ");
        if (cleaned.split(";").some((stmt) => DANGER_RE.test(stmt))) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          return { ok: false as const, reason: "unsafe" as const };
        }
      }
      try {
        const mode = databaseType === "dameng" && explainMode === "autotrace" ? "autotrace" : "explain";
        const planText = (await api.getExplainInfo(connectionId, database, executionSchema, sql, mode)) as string | undefined;
        if (isCurrent()) {
          if (planText && planText.length > 0) {
            tab.explainPlan = databaseType === "oracle" ? parseOracleExplainText(planText) : parseDamengExplainText(planText);
            tab.explainSql = explainSql;
            tab.explainError = undefined;
          } else {
            tab.explainPlan = undefined;
            tab.explainError = "No explain plan returned";
          }
        }
      } catch (e: any) {
        if (isCurrent()) {
          tab.explainPlan = undefined;
          // Backend rejections contain the real ORA/Agent diagnostic; only successful empty responses use the generic empty-plan message.
          tab.explainError = formatError(e);
        }
      } finally {
        finish();
      }
      return { ok: true as const, sql: explainSql };
    }

    if (databaseType === "mysql") {
      let tableBuilt: BuildExplainSqlResult;
      let jsonBuilt: BuildExplainSqlResult;
      try {
        [tableBuilt, jsonBuilt] = await Promise.all([buildExplainSql(databaseType, sql, "standard"), buildExplainSql(databaseType, sql, "json")]);
      } catch (e: any) {
        if (isCurrent()) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          tab.explainError = String(e?.message || e);
        }
        return { ok: true as const, sql: "" };
      }
      if (!isCurrent()) {
        return { ok: true as const, sql: jsonBuilt.ok ? jsonBuilt.sql : "" };
      }
      if (!tableBuilt.ok || !jsonBuilt.ok) {
        const failed = !tableBuilt.ok ? tableBuilt : jsonBuilt;
        const reason = !tableBuilt.ok ? tableBuilt.reason : !jsonBuilt.ok ? jsonBuilt.reason : "unsupported";
        if (isCurrent()) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          tab.explainError = reason;
        }
        return failed;
      }

      let tableSql = tableBuilt.sql;
      let jsonSupportedByServer: boolean | undefined;
      tab.explainTableSql = tableSql;
      tab.explainSql = undefined;
      // Keep the two EXPLAIN statements on the same one-connection MySQL session.
      const clientSessionId = `${tabClientSessionId(tab, "explain")}:${executionId}`;
      tab.explainClientSessionId = clientSessionId;
      try {
        let tableResult: QueryResult | undefined;
        let tableError: unknown;
        try {
          tableResult = await api.executeQuery(connectionId, database, tableSql, executionSchema, executionId, {
            clientSessionId,
            catalog: catalog,
            timeoutSecs: queryTimeoutSecs,
          });
        } catch (error: unknown) {
          const compatibility = mysqlExplainCompatibilityHint(error, tableSql);
          jsonSupportedByServer = compatibility?.supportsJson;
          if (compatibility?.fallbackSql && isCurrent()) {
            tableSql = compatibility.fallbackSql;
            tab.explainTableSql = tableSql;
            try {
              tableResult = await api.executeQuery(connectionId, database, tableSql, executionSchema, executionId, {
                clientSessionId,
                catalog: catalog,
                timeoutSecs: queryTimeoutSecs,
              });
            } catch (fallbackError: unknown) {
              tableError = fallbackError;
            }
          } else {
            tableError = error;
          }
        }
        if (isCurrent()) {
          if (tableResult) {
            tab.explainTableResult = markQueryResultRowsRaw(tableResult);
            tab.explainTableError = undefined;
          } else if (tableError !== undefined) {
            tab.explainTableResult = undefined;
            tab.explainTableError = formatError(tableError);
          }
        }

        // A canceled or superseded standard request must not start a fallback or JSON request.
        if (!isCurrent()) {
          return { ok: true as const, sql: tableSql };
        }

        // ADB MySQL advertises its accepted formats in the first error; avoid a second known-invalid request.
        if (jsonSupportedByServer === false) {
          if (isCurrent()) {
            tab.explainPlan = undefined;
            tab.explainError = tab.explainTableResult ? undefined : tab.explainTableError;
          }
          return { ok: true as const, sql: tableSql };
        }

        try {
          if (isCurrent()) tab.explainSql = jsonBuilt.sql;
          const jsonResult = await api.executeQuery(connectionId, database, jsonBuilt.sql, executionSchema, executionId, {
            clientSessionId,
            catalog: catalog,
            timeoutSecs: queryTimeoutSecs,
          });
          if (isCurrent()) {
            tab.explainPlan = parseExplainResult("mysql", jsonResult);
            tab.explainError = undefined;
          }
        } catch (e: any) {
          if (isCurrent()) {
            tab.explainPlan = undefined;
            // Keep a usable tabular plan visible when the server explicitly rejects JSON.
            const compatibility = mysqlExplainCompatibilityHint(e, jsonBuilt.sql);
            tab.explainError = compatibility?.supportsJson === false && tab.explainTableResult ? undefined : formatError(e);
          }
        }
      } finally {
        finish();
        if (tab.explainClientSessionId === clientSessionId) tab.explainClientSessionId = undefined;
        void closeClientSessionId(connectionId, database, clientSessionId, catalog, { tabId: tab.id, explainExecutionId: executionId });
      }
      return { ok: true as const, sql: tab.explainSql ?? tableSql };
    }

    if (databaseType === "sqlserver") {
      // SQL Server reuses the autotrace toggle to ask for the actual execution plan:
      // STATISTICS XML runs the statement and adds runtime counters to the same
      // ShowPlanXML document, while SHOWPLAN_XML only estimates.
      const actualPlan = explainMode === "autotrace";
      const planCaptureOn = actualPlan ? "SET STATISTICS XML ON;" : "SET SHOWPLAN_XML ON;";
      const planCaptureOff = actualPlan ? "SET STATISTICS XML OFF;" : "SET SHOWPLAN_XML OFF;";
      let built: BuildExplainSqlResult;
      try {
        built = actualPlan ? await buildExplainSql(databaseType, sql, "json", true) : await buildExplainSql(databaseType, sql);
      } catch (e: any) {
        if (!isCurrent()) return { ok: true as const, sql: "" };
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = String(e?.message || e);
        return { ok: true as const, sql: "" };
      }
      if (!isCurrent()) return built;
      if (!built.ok) {
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = built.reason;
        return built;
      }

      tab.explainSql = built.sql;
      const clientSessionId = `${tabClientSessionId(tab, "explain")}:${executionId}`;
      tab.explainClientSessionId = clientSessionId;
      let planCaptureEnabled = false;
      try {
        await api.executeQuery(connectionId, database, planCaptureOn, executionSchema, executionId, {
          clientSessionId,
          timeoutSecs: queryTimeoutSecs,
          executionMode: "simple",
        });
        planCaptureEnabled = true;
        if (!isCurrent()) {
          return { ok: true as const, sql: built.sql };
        }

        const results = await api.executeMulti(connectionId, database, sql, executionSchema, executionId, {
          clientSessionId,
          timeoutSecs: queryTimeoutSecs,
          executionMode: "simple",
        });
        if (isCurrent()) {
          const outcome = sqlServerExplainResult(results);
          if (outcome.error !== undefined) {
            tab.explainPlan = undefined;
            tab.explainError = outcome.error;
          } else if (outcome.result) {
            tab.explainPlan = parseExplainResult("sqlserver", outcome.result);
            tab.explainError = undefined;
          } else {
            tab.explainPlan = undefined;
            tab.explainError = i18n.global.t("explain.empty");
          }
        }
      } catch (e: any) {
        if (isCurrent()) {
          tab.explainPlan = undefined;
          tab.explainError = String(e?.message || e);
        }
      } finally {
        if (planCaptureEnabled) {
          try {
            await api.executeQuery(connectionId, database, planCaptureOff, executionSchema, undefined, {
              clientSessionId,
              timeoutSecs: queryTimeoutSecs > 0 ? Math.min(queryTimeoutSecs, 5) : 5,
              executionMode: "simple",
            });
          } catch (error) {
            console.warn("[DBX][sqlserver-explain:cleanup:error]", { tabId: tab.id, error });
          }
        }
        finish();
        if (tab.explainClientSessionId === clientSessionId) tab.explainClientSessionId = undefined;
        await closeClientSessionId(connectionId, database, clientSessionId, catalog, { tabId: tab.id, explainExecutionId: executionId });
      }
      return { ok: true as const, sql: built.sql };
    }

    const postgresAnalyze = databaseType === "postgres" && explainMode === "autotrace";
    const built = await (postgresAnalyze ? buildExplainSql(databaseType, sql, "json", true) : buildExplainSql(databaseType, sql)).catch(handleBuildError);
    if (!isCurrent()) return built;
    if (!built.ok) {
      tab.explainPlan = undefined;
      tab.explainError = built.reason;
      tab.isExplaining = false;
      tab.explainExecutionId = undefined;
      return built;
    }

    tab.explainSql = built.sql;
    const isolatedExplainSession = postgresAnalyze || databaseType === "goldendb";
    const clientSessionId = isolatedExplainSession ? `${tabClientSessionId(tab, "explain")}:${executionId}` : tabClientSessionId(tab, "explain");
    if (isolatedExplainSession) tab.explainClientSessionId = clientSessionId;
    try {
      const result = await api.executeQuery(connectionId, database, built.sql, executionSchema, executionId, {
        clientSessionId,
        catalog: catalog,
        timeoutSecs: queryTimeoutSecs,
        executionMode: postgresAnalyze ? "postgres_read_only_transaction" : undefined,
      });
      if (isCurrent()) {
        if (databaseType === "goldendb") {
          if (isQueryExecutionErrorResult(result)) {
            tab.explainError = String(result.rows[0]?.[0] ?? i18n.global.t("explain.empty"));
          } else {
            tab.explainTableResult = markQueryResultRowsRaw(result);
            tab.explainError = undefined;
          }
        } else {
          tab.explainPlan = parseExplainResult(databaseType as ExplainPlanDatabaseType, result);
          tab.explainError = undefined;
        }
      }
    } catch (e: any) {
      if (isCurrent()) {
        tab.explainPlan = undefined;
        tab.explainError = String(e?.message || e);
      }
    } finally {
      finish();
      if (tab.explainClientSessionId === clientSessionId) tab.explainClientSessionId = undefined;
      const closePromise = closeClientSessionId(connectionId, database, clientSessionId, catalog, { tabId: tab.id, explainExecutionId: executionId });
      if (postgresAnalyze) await closePromise;
      else void closePromise;
    }
    return { ok: true as const, sql: built.sql };
  }
  async function cancelTabExplain(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.isExplaining || !tab.explainExecutionId) return false;

    const executionId = tab.explainExecutionId;
    // Invalidate locally before the remote cancellation call so no later stage can start.
    tab.isExplaining = false;
    tab.explainExecutionId = undefined;
    try {
      return await api.cancelQuery(executionId);
    } catch {
      return false;
    }
  }

  return { clearExplain, explainTabSql, cancelTabExplain };
}
