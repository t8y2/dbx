import { expect, it } from "vitest";
import { createI18n } from "vue-i18n";
import zh from "@/i18n/locales/zh-CN";
import en from "@/i18n/locales/en";
import { nativeJobColumnLabel } from "./nativeJobColumnLabel";

it("updates summary, definition and history headings with the locale and keeps vendor keys", () => {
  const nativeJobs = zh.nativeJobs as typeof en.nativeJobs;
  const { t, te, locale } = createI18n({ legacy: false, locale: "zh", messages: { zh: { nativeJobs, damengJobAdmin: zh.damengJobAdmin as typeof en.damengJobAdmin }, en: { nativeJobs: en.nativeJobs, damengJobAdmin: en.damengJobAdmin } } }).global;
  const label = (name: string) => nativeJobColumnLabel(name, t, te);
  expect(["OWNER", "JOB_NAME", "job_type", "LAST_RUN_DATE", "LOG_DATE", "COMMAND_INPUT"].map(label)).toEqual(["所有者", "作业名", "作业类型", "上次执行时间", "日志时间", "SQL 正文或原生配置参数"]);
  expect(label("SCHEMA_USER")).toBe(nativeJobs.definitionFields.SCHEMA_USER);
  expect(label("JOBID")).toBe(label("JOB_ID"));
  expect(label("ENABLED")).toBe(label("ENABLE"));
  for (const [name, value] of Object.entries(nativeJobs.metadataFields)) expect(label(name)).toBe(value);
  expect(label("Extra.Field")).toBe("Extra.Field");
  expect(label("future_key")).toBe("future_key");
  locale.value = "en";
  for (const [name, value] of Object.entries(en.nativeJobs.metadataFields)) expect(label(name)).toBe(value);
  expect(label("LOG_ID")).toBe("Log ID");
  expect(label("OWNER")).toBe(en.nativeJobs.owner);
});
