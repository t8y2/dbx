#!/usr/bin/env node
// Renders the beta release body in the shape the stable notes use: Chinese
// section headings, one line per user-visible change, contributor and PR links,
// and no test/chore/ci rows. GitHub's `--generate-notes` lists every merge in
// English and includes maintenance noise, which is what this replaces.
//
// The script collects facts itself and only asks the model to rewrite each
// change into one Chinese line. Links, PR numbers and attribution are appended
// by this script, so a bad model answer can never fabricate a link; invalid
// answers fall back to the deterministic text.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const SECTION_ORDER = ["新功能", "改进", "修复"];

const TYPE_SECTIONS = new Map([
  ["feat", "新功能"],
  ["feature", "新功能"],
  ["fix", "修复"],
  ["hotfix", "修复"],
  ["perf", "改进"],
  ["refactor", "改进"],
  ["style", "改进"],
]);

// Maintenance-only types do not belong in a user-facing changelog.
const SKIP_TYPES = new Set(["test", "tests", "chore", "ci", "build", "docs", "doc"]);

const BOT_LOGINS = new Set(["dependabot[bot]", "renovate[bot]", "github-actions[bot]", "renovate"]);

const TITLE_PATTERN = /^([a-zA-Z]+)(?:\([^)]*\))?!?:\s*(.*)$/;

const CJK_PATTERN = /[㐀-鿿]/;
const SUMMARY_HEADING = /^#{1,6}\s*变更说明[^\n]*$/m;
const MAX_SUMMARY_CHARS = 110;
const MAX_DETAIL_CHARS = 600;
const MAX_AI_SUMMARY_CHARS = 80;

const AI_SYSTEM_PROMPT = `你是 DBX 数据库客户端的 release note 编辑。
输入是一个 JSON 对象，entries 数组中每条是一次已合并的变更，字段：
- index：条目序号，原样返回；
- kind：所属分类（新功能/改进/修复），仅作参考；
- title：PR 标题；
- detail：贡献者写的变更说明（可能为空）。

为每条变更写一句话说明，要求：
1. 一律使用简体中文；产品名、命令、参数、错误码保留原文写法（如 openGauss、CSV、ARITHABORT）。
2. 不超过 40 个汉字，只写这一条变更做了什么，不写背景、不写影响面、不写"本 PR"；句尾不加句号。
3. 只使用 title 和 detail 里的事实，不补充、不推断、不夸大。
4. 不要出现链接、PR 编号、@用户名、版本号、issue 编号。
5. 信息不足时用最短的客观描述。
只输出 JSON：{"entries":[{"index":0,"summary":"..."}]}，不要输出任何其他文本。`;

/** Classifies one PR title. Returns `null` for maintenance-only changes. */
export function classifyTitle(title) {
  const trimmed = String(title ?? "").trim();
  if (!trimmed) return null;
  const match = trimmed.match(TITLE_PATTERN);
  if (!match) return { section: "改进", text: trimmed };
  const type = match[1].toLowerCase();
  if (SKIP_TYPES.has(type)) return null;
  return { section: TYPE_SECTIONS.get(type) ?? "改进", text: match[2].trim() || trimmed };
}

/**
 * Pulls the one-line Chinese summary contributors write under `变更说明` in the
 * PR template. Returns `null` when the body has none.
 */
export function extractChangeSummary(body) {
  const text = String(body ?? "").replace(/\r\n/g, "\n");
  const heading = SUMMARY_HEADING.exec(text);
  if (!heading) return null;

  const afterHeading = text.slice(heading.index + heading[0].length);
  const nextHeading = afterHeading.search(/^#{1,6}\s/m);
  const block = nextHeading === -1 ? afterHeading : afterHeading.slice(0, nextHeading);

  for (const rawLine of block.split("\n")) {
    const line = rawLine
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (!line || !CJK_PATTERN.test(line)) continue;
    const sentence = line.split(/(?<=[。！？])/)[0].trim();
    const summary = sentence.length > MAX_SUMMARY_CHARS ? `${sentence.slice(0, MAX_SUMMARY_CHARS)}…` : sentence;
    return summary.replace(/[。，,、：:；;]\s*$/, "");
  }
  return null;
}

/** The text sent to the model when a PR has no Chinese summary to reuse. */
export function extractDetail(body) {
  const text = String(body ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}

/** Builds the section entries, skipping bots and maintenance-only PRs. */
export function collectEntries(prs) {
  const entries = [];
  for (const pr of prs) {
    if (BOT_LOGINS.has(String(pr.author ?? ""))) continue;
    const classified = classifyTitle(pr.title);
    if (!classified) continue;
    const summary = extractChangeSummary(pr.body);
    entries.push({
      number: pr.number,
      url: pr.url,
      author: pr.author ?? "unknown",
      section: classified.section,
      title: classified.text,
      detail: summary ?? extractDetail(pr.body),
      text: summary ?? classified.text,
    });
  }
  return entries;
}

/** Renders the body from entries. Returns `null` when nothing is left. */
export function renderEntries(entries, compareUrl) {
  const sections = new Map(SECTION_ORDER.map((name) => [name, []]));
  for (const entry of entries) {
    sections.get(entry.section).push(`- ${entry.text} (contributed by @${entry.author}) (PR [#${entry.number}](${entry.url}))`);
  }

  const lines = [];
  for (const name of SECTION_ORDER) {
    const items = sections.get(name);
    if (items.length === 0) continue;
    lines.push(`### ${name}`, ...items, "");
  }
  if (lines.length === 0) return null;
  lines.push(`**完整变更**: ${compareUrl}`);
  return `${lines.join("\n")}\n`;
}

/** Convenience wrapper for callers that only have PRs. */
export function renderNotes(prs, compareUrl) {
  return renderEntries(collectEntries(prs), compareUrl);
}

/** Rejects model output that could forge links, mentions or references. */
export function isSafeSummary(summary) {
  if (typeof summary !== "string") return false;
  const text = summary.trim();
  if (!text || text.length > MAX_AI_SUMMARY_CHARS) return false;
  if (/[\r\n]/.test(text)) return false;
  if (/https?:\/\//i.test(text)) return false;
  if (/@[A-Za-z0-9_-]+/.test(text)) return false;
  if (/#\d+/.test(text)) return false;
  if (/\[[^\]]*\]\([^)]*\)/.test(text)) return false;
  return true;
}

/**
 * Parses the model answer into one summary per entry. Returns `null` when the
 * answer is unparseable; individual bad rows become `null` and keep the
 * deterministic text.
 */
export function parseAiSummaries(content, count) {
  const stripped = String(content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.entries;
  if (!Array.isArray(list)) return null;

  const summaries = new Array(count).fill(null);
  for (const item of list) {
    const index = Number(item?.index);
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    const summary = typeof item?.summary === "string" ? item.summary.trim() : "";
    if (isSafeSummary(summary)) summaries[index] = summary;
  }
  return summaries;
}

export function buildAiRequest(entries, { model = "deepseek-v4-pro" } = {}) {
  return {
    model,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: AI_SYSTEM_PROMPT },
      {
        role: "user",
        content: JSON.stringify({
          entries: entries.map((entry, index) => ({
            index,
            kind: entry.section,
            title: entry.title,
            detail: entry.detail,
          })),
        }),
      },
    ],
  };
}

async function rewriteWithAi(entries) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    console.error("[beta-notes] DEEPSEEK_API_KEY is not set; keeping the deterministic text.");
    return null;
  }
  const apiUrl = process.env.DEEPSEEK_API_URL || "https://api.deepseek.com/chat/completions";
  const model = process.env.DEEPSEEK_MODEL || "deepseek-v4-pro";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(buildAiRequest(entries, { model })),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error(`[beta-notes] AI request failed: HTTP ${response.status}`);
      return null;
    }
    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content ?? "";
    const summaries = parseAiSummaries(content, entries.length);
    if (!summaries) console.error("[beta-notes] AI answer was not valid JSON; keeping the deterministic text.");
    return summaries;
  } catch (error) {
    console.error(`[beta-notes] AI request failed: ${error?.message ?? error}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

function utcDate(isoTimestamp) {
  return isoTimestamp.slice(0, 10);
}

function parseArgs(argv) {
  const args = { repo: process.env.GITHUB_REPOSITORY || "t8y2/dbx", ai: false };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--tag") args.tag = argv[++index];
    else if (name === "--previous") args.previous = argv[++index];
    else if (name === "--ai") args.ai = true;
  }
  return args;
}

async function main() {
  const { repo, tag, previous, ai } = parseArgs(process.argv.slice(2));
  if (!tag) {
    console.error("usage: beta-release-notes.mjs --tag <tag> [--previous <tag>] [--ai]");
    process.exit(1);
  }

  const current = JSON.parse(gh(["api", `repos/${repo}/releases/tags/${tag}`]));
  const previousTag =
    previous ||
    JSON.parse(
      gh(["release", "list", "--repo", repo, "--limit", "20", "--json", "tagName", "--jq", `[.[] | select(.tagName != "${tag}")][0].tagName`]),
    );
  const previousRelease = JSON.parse(gh(["api", `repos/${repo}/releases/tags/${previousTag}`]));

  const from = utcDate(previousRelease.published_at ?? previousRelease.created_at);
  const to = utcDate(current.created_at);
  const prs = JSON.parse(
    gh([
      "pr", "list",
      "--repo", repo,
      "--state", "merged",
      "--limit", "300",
      "--search", `merged:${from}..${to}`,
      "--json", "number,title,body,author,mergedAt,url",
    ]),
  )
    .filter((pr) => pr.mergedAt > (previousRelease.published_at ?? previousRelease.created_at))
    .filter((pr) => pr.mergedAt <= current.created_at)
    .map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body,
      author: pr.author?.login ?? "unknown",
      url: pr.url,
    }));

  const entries = collectEntries(prs);
  if (ai && entries.length > 0) {
    const summaries = await rewriteWithAi(entries);
    if (summaries) {
      entries.forEach((entry, index) => {
        if (summaries[index]) entry.text = summaries[index];
      });
    }
  }

  const compareUrl = `https://github.com/${repo}/compare/${previousTag}...${tag}`;
  const body = renderEntries(entries, compareUrl);
  if (!body) {
    // Nothing user-visible in this window; let the caller fall back.
    process.exit(2);
  }
  process.stdout.write(body);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
