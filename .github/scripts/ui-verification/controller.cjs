// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.
'use strict';
const fs = require('node:fs');
const { API } = require('./gate.cjs');
const { dispatch } = require('./dispatch.cjs');
const OWN_WORKFLOWS = new Set(['UI verification admission', 'Agentic UI verification plan', 'Hosted Windows live UI verification']);

async function candidates(api, event, eventName) {
  if (['pull_request_target', 'workflow_dispatch'].includes(eventName)) {
    const pr = Number(event.pull_request?.number || event.inputs?.pr);
    if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('Invalid PR number');
    return [{ pr, head: event.pull_request?.head?.sha }];
  }
  let sha, repository;
  if (eventName === 'workflow_run') {
    const run = event.workflow_run;
    if (OWN_WORKFLOWS.has(run?.name)) return [];
    if (run?.status !== 'completed') throw new Error('Unrecognized workflow completion');
    sha = run.head_sha;
    repository = run.repository?.full_name;
  } else if (['check_run', 'check_suite'].includes(eventName)) {
    if (event.action !== 'completed') throw new Error('Unrecognized check completion');
    sha = event[eventName]?.head_sha;
    repository = event.repository?.full_name;
  } else if (eventName === 'status') {
    sha = event.sha;
    repository = event.repository?.full_name;
  } else {
    throw new Error('Unrecognized admission event');
  }
  if (repository !== api.repository || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Unrecognized admission commit');
  // Fork/CI payloads may omit PRs. Associate through trusted immutable commit metadata.
  const pulls = await api.pages(`repos/${api.repository}/commits/${sha}/pulls`);
  return pulls.filter(p => p.state === 'open' && (p.head.sha === sha || p.merge_commit_sha === sha) &&
    p.base.repo.full_name === api.repository).map(p => ({ pr: p.number, head: p.head.sha }));
}
async function runController(api, event, eventName, options = {}) {
  const results = [];
  for (const candidate of await candidates(api, event, eventName)) {
    results.push(await dispatch({ pr: candidate.pr, expectedHead: candidate.head }, { ...options, api, eventName }));
  }
  return results;
}
if (require.main === module) {
  (async () => {
    const api = new API({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    await runController(api, event, process.env.GITHUB_EVENT_NAME);
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { candidates, runController };
