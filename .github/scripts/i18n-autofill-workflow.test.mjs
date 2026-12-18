import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TARGET_LOCALES } from "./i18n-autofill.mjs";
import { resolveAutofillPull } from "./i18n-autofill-request.mjs";

const script = fileURLToPath(new URL("./i18n-autofill.mjs", import.meta.url));
const readWorkflow = (file) => readFileSync(new URL(`../workflows/${file}.yml`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const fork = { id: 2, owner: { login: "contributor" } };
const pull = {
  number: 42,
  state: "open",
  draft: false,
  base: { repo: { id: 1 } },
  head: { repo: fork, ref: "translate", sha: "new" },
};

async function resolvePull({ incoming, current = pull, history = [pull], pages = [[{ filename: "apps/desktop/src/i18n/locales/zh-CN.ts" }]] } = {}) {
  const list = () => {};
  const listFiles = () => {};
  const paginate = async (method, args) => {
    assert.equal(method, list);
    assert.equal(args.state, "open");
    assert.equal(args.head, "contributor:translate");
    return history.filter((entry) => entry.state === args.state);
  };
  paginate.iterator = async function* (method) {
    assert.equal(method, listFiles);
    for (const data of pages) yield { data };
  };
  const github = {
    paginate,
    rest: {
      actions: {
        getWorkflow: async ({ workflow_id }) => {
          assert.equal(workflow_id, "i18n-autofill-request.yml");
          return { data: { id: 10 } };
        },
      },
      pulls: { list, listFiles, get: async () => ({ data: current }) },
    },
  };
  const context = {
    repo: { owner: "upstream", repo: "dbx" },
    payload: {
      repository: { id: 1 },
      workflow_run: {
        event: "pull_request",
        conclusion: "success",
        repository: { id: 1 },
        workflow_id: 10,
        head_repository: fork,
        head_branch: "translate",
        head_sha: "new",
        pull_requests: [],
        ...incoming,
      },
    },
  };
  return resolveAutofillPull(github, context);
}

test("fork PRs send an unprivileged signal to the default-branch autofill workflow", () => {
  const worker = readWorkflow("i18n-autofill");
  assert.match(worker, /workflow_run:\n    workflows: \[I18n Autofill Request\]\n    types: \[completed\]/);
  assert.doesNotMatch(worker, /pull_request_target:|allow-unsafe-pr-checkout|download-artifact|actions\/cache/);
  const signal = readWorkflow("i18n-autofill-request");
  assert.match(signal, /pull_request:\n    types: \[opened, synchronize, reopened, ready_for_review\]/);
  assert.match(signal, /permissions: \{\}/);
  assert.doesNotMatch(signal, /secrets\.|uses:/);
});

test("resolves an unambiguous fork PR and checks paths across all result pages", async () => {
  const unrelated = [{ filename: "README.md" }];
  assert.equal(await resolvePull(), pull);
  assert.equal(await resolvePull({ history: [pull, { ...pull, number: 43, state: "closed" }] }), pull);
  assert.equal(await resolvePull({ incoming: { pull_requests: [{ number: 42 }] }, history: [] }), pull);
  assert.equal(await resolvePull({ pages: [unrelated, [{ filename: "moved", previous_filename: "apps/desktop/src/i18n/locales/zh-CN.ts" }]] }), pull);
  assert.equal(await resolvePull({ pages: [unrelated] }), undefined);
});

test("ignores unhealthy signals, stale or draft PRs, and ambiguous fork ownership", async () => {
  for (const incoming of [{ repository: { id: 3 } }, { workflow_id: 11 }, { conclusion: "failure" }, { event: "push" }, { head_sha: "old" }, { head_repository: { id: 3 } }, { pull_requests: [{ number: 42 }, { number: 43 }] }]) {
    assert.equal(await resolvePull({ incoming }), undefined);
  }
  for (const current of [
    { ...pull, draft: true },
    { ...pull, state: "closed" },
  ]) {
    assert.equal(await resolvePull({ current }), undefined);
  }
  const history = [pull, { ...pull, number: 43 }];
  assert.equal(await resolvePull({ history }), undefined);
});

test("reads base and head shared messages from their Git blobs", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "dbx-i18n-blobs-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const locales = join(directory, "apps/desktop/src/i18n/locales");
  mkdirSync(locales, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(locales, "zh-CN.ts"), 'import { shared } from "./shared";\nexport default {\n  ...shared,\n};\n');
  writeFileSync(join(locales, "shared.ts"), 'export const shared = { old: "旧" };\n');
  for (const locale of TARGET_LOCALES) {
    writeFileSync(join(locales, `${locale}.ts`), 'export default {\n  old: "Old",\n};\n');
  }
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(locales, "shared.ts"), 'export const shared = { old: "旧", new: "新" };\n');
  git("commit", "-qam", "Head");
  const head = git("rev-parse", "HEAD");
  const dryRun = () =>
    execFileSync(process.execPath, [script, "--dry-run", "--mock-translations", "--base-ref", base, "--head-ref", head], {
      cwd: directory,
      encoding: "utf8",
    });
  writeFileSync(join(locales, "shared.ts"), 'export const shared = { onlyInWorktree: "其他" };\n');
  const output = dryRun();
  assert.match(output, /Found 1 new zh-CN i18n key/);
  assert.match(output, /- new\n/);
  assert.doesNotMatch(output, /onlyInWorktree/);

  writeFileSync(join(locales, "zh-CN.ts"), 'import { outside } from "../../../outside";\nexport default {\n  ...outside,\n};\n');
  git("commit", "-qam", "Path outside locale data");
  assert.throws(
    () =>
      execFileSync(process.execPath, [script, "--dry-run", "--mock-translations", "--base-ref", base, "--head-ref", "HEAD"], {
        cwd: directory,
        encoding: "utf8",
        stdio: "pipe",
      }),
    /Locale import outside/,
  );

  const linkBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: directory, input: "../../../outside", encoding: "utf8" }).trim();
  git("update-index", "--cacheinfo", `120000,${linkBlob},apps/desktop/src/i18n/locales/zh-CN.ts`);
  git("commit", "-qm", "Locale symlink");
  assert.throws(
    () =>
      execFileSync(process.execPath, [script, "--dry-run", "--mock-translations", "--base-ref", base, "--head-ref", "HEAD"], {
        cwd: directory,
        encoding: "utf8",
        stdio: "pipe",
      }),
    /Not a regular locale file/,
  );
});
