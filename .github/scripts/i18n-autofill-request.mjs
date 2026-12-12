const REQUEST_WORKFLOW = "i18n-autofill-request.yml";
const relevantPath = /^(?:apps\/desktop\/src\/i18n\/locales\/|\.github\/(?:scripts\/i18n-autofill[^/]*\.mjs|workflows\/i18n-autofill[^/]*\.yml)$)/;

export async function resolveAutofillPull(github, context) {
  const { repository, workflow_run: run } = context.payload;
  const source = run.head_repository;
  const repo = context.repo;
  if (run.event !== "pull_request" || run.conclusion !== "success" || run.repository?.id !== repository.id || !source?.id || !run.head_branch || !run.head_sha || !Array.isArray(run.pull_requests)) return;

  const { data: workflow } = await github.rest.actions.getWorkflow({ ...repo, workflow_id: REQUEST_WORKFLOW });
  if (run.workflow_id !== workflow.id) return;

  let pullNumber = run.pull_requests.length === 1 ? run.pull_requests[0]?.number : undefined;
  if (run.pull_requests.length === 0 && source.owner?.login) {
    // A fork run can omit its PR. Only the current open PR can receive a patch for this exact head.
    const openPulls = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: "open",
      head: `${source.owner.login}:${run.head_branch}`,
      per_page: 100,
    });
    const matches = openPulls.filter((pull) => pull.head.ref === run.head_branch && (!pull.head.repo?.id || pull.head.repo.id === source.id));
    if (matches.length === 1 && matches[0].head.repo?.id === source.id) pullNumber = matches[0].number;
  }
  if (!Number.isInteger(pullNumber)) return;

  const params = { ...repo, pull_number: pullNumber };
  const { data: pull } = await github.rest.pulls.get(params);
  if (pull.state !== "open" || pull.draft !== false || pull.base.repo.id !== repository.id || pull.head.repo?.id !== source.id || pull.head.ref !== run.head_branch || pull.head.sha !== run.head_sha) return;

  // Do not trust a successful signal to have honored the default branch's path filters.
  for await (const { data: files } of github.paginate.iterator(github.rest.pulls.listFiles, { ...params, per_page: 100 })) {
    if (files.some((file) => relevantPath.test(file.filename) || relevantPath.test(file.previous_filename))) return pull;
  }
}
