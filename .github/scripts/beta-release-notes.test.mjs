import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAiRequest,
  classifyTitle,
  collectEntries,
  extractChangeSummary,
  isSafeSummary,
  parseAiSummaries,
  renderEntries,
  renderNotes,
} from "./beta-release-notes.mjs";

const compareUrl = "https://github.com/t8y2/dbx/compare/v1.0.0...v1.1.0-beta.1";

function pr(overrides) {
  return {
    number: 1,
    title: "feat(editor): add thing",
    body: "",
    author: "alice",
    url: "https://github.com/t8y2/dbx/pull/1",
    ...overrides,
  };
}

test("classifies conventional prefixes into the stable sections", () => {
  assert.deepEqual(classifyTitle("feat(editor): add thing"), { section: "新功能", text: "add thing" });
  assert.deepEqual(classifyTitle("feature: add thing"), { section: "新功能", text: "add thing" });
  assert.deepEqual(classifyTitle("fix(db): repair thing"), { section: "修复", text: "repair thing" });
  assert.deepEqual(classifyTitle("perf(ui): faster"), { section: "改进", text: "faster" });
  assert.deepEqual(classifyTitle("refactor: tidy"), { section: "改进", text: "tidy" });
  assert.deepEqual(classifyTitle("untitled change"), { section: "改进", text: "untitled change" });
  assert.equal(classifyTitle("test(sql): cover thing"), null);
  assert.equal(classifyTitle("chore: bump deps"), null);
  assert.equal(classifyTitle("ci: split jobs"), null);
  assert.equal(classifyTitle(""), null);
});

test("extracts the Chinese change summary and ignores English-only bodies", () => {
  const body = ["## 变更说明 / Change Description", "", "为标签页分组新增批量关闭操作，方便快速清理。", "", "## 变更类型"].join("\n");
  assert.equal(extractChangeSummary(body), "为标签页分组新增批量关闭操作，方便快速清理");
  assert.equal(extractChangeSummary("## Summary\n\nAdds a thing."), null);
  assert.equal(extractChangeSummary(""), null);
});

test("strips markdown bullets and bold from the summary", () => {
  const body = "### 变更说明\n\n- **修复** `ARITHABORT` 未设置的问题：影响索引查询。\n";
  assert.equal(extractChangeSummary(body), "修复 ARITHABORT 未设置的问题：影响索引查询");
});

test("collects entries, skipping bots and maintenance PRs", () => {
  const entries = collectEntries([
    pr({ number: 1, title: "feat(editor): add thing" }),
    pr({ number: 2, title: "test(editor): cover thing" }),
    pr({ number: 3, title: "fix(db): repair thing", author: "dependabot[bot]" }),
    pr({
      number: 4,
      title: "fix(tabs): repair tabs",
      body: "## 变更说明\n\n修复标签页顺序错乱。",
    }),
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].number, 1);
  assert.equal(entries[0].text, "add thing");
  assert.equal(entries[1].number, 4);
  assert.equal(entries[1].text, "修复标签页顺序错乱");
  assert.equal(entries[1].detail, "修复标签页顺序错乱");
});

test("renders sections in the stable order with attribution and compare link", () => {
  const body = renderNotes(
    [
      pr({ number: 1, title: "fix(db): repair thing" }),
      pr({ number: 2, title: "feat(ui): add thing" }),
      pr({ number: 3, title: "perf(ui): faster" }),
    ],
    compareUrl,
  );
  assert.equal(
    body,
    [
      "### 新功能",
      "- add thing (contributed by @alice) (PR [#2](https://github.com/t8y2/dbx/pull/1))",
      "",
      "### 改进",
      "- faster (contributed by @alice) (PR [#3](https://github.com/t8y2/dbx/pull/1))",
      "",
      "### 修复",
      "- repair thing (contributed by @alice) (PR [#1](https://github.com/t8y2/dbx/pull/1))",
      "",
      `**完整变更**: ${compareUrl}`,
      "",
    ].join("\n"),
  );
});

test("returns null when only maintenance changes exist", () => {
  assert.equal(renderNotes([pr({ title: "chore: bump deps" })], compareUrl), null);
  assert.equal(renderEntries([], compareUrl), null);
});

test("rejects model output that could forge links or references", () => {
  assert.equal(isSafeSummary("为标签页分组新增批量关闭操作"), true);
  assert.equal(isSafeSummary("see https://evil.example"), false);
  assert.equal(isSafeSummary("thanks @someone"), false);
  assert.equal(isSafeSummary("fixes #123"), false);
  assert.equal(isSafeSummary("[x](https://evil.example)"), false);
  assert.equal(isSafeSummary("two\nlines"), false);
  assert.equal(isSafeSummary(""), false);
  assert.equal(isSafeSummary("长".repeat(81)), false);
});

test("parses model answers and drops unsafe or unknown rows", () => {
  const answer = JSON.stringify({
    entries: [
      { index: 0, summary: "新增批量关闭标签页" },
      { index: 1, summary: "see https://evil.example" },
      { index: 9, summary: "越界" },
      { index: 2, summary: "" },
    ],
  });
  assert.deepEqual(parseAiSummaries(answer, 3), ["新增批量关闭标签页", null, null]);
  assert.deepEqual(parseAiSummaries("```json\n{\"entries\":[{\"index\":0,\"summary\":\"修复问题\"}]}\n```", 1), ["修复问题"]);
  assert.equal(parseAiSummaries("not json", 1), null);
  assert.equal(parseAiSummaries('{"entries":{}}', 1), null);
});

test("builds a constrained, low-temperature request", () => {
  const entries = collectEntries([pr({ title: "feat(ui): add thing", body: "## 变更说明\n\n新增功能。" })]);
  const request = buildAiRequest(entries, { model: "deepseek-v4-pro" });
  assert.equal(request.model, "deepseek-v4-pro");
  assert.equal(request.temperature, 0.2);
  assert.deepEqual(request.response_format, { type: "json_object" });
  assert.equal(request.messages[0].role, "system");
  assert.match(request.messages[0].content, /简体中文/);
  const payload = JSON.parse(request.messages[1].content);
  assert.deepEqual(payload.entries, [{ index: 0, kind: "新功能", title: "add thing", detail: "新增功能" }]);
});
