// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.
'use strict';
const { API, evaluate } = require('./gate.cjs');
const fs = require('node:fs');

async function dispatch({ pr, expectedHead, worker = false, fingerprint, policy, checklist = '' }, options = {}) {
  const api = options.api || new API({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const gate = await evaluate(api, pr, { expectedHead, root: options.root || process.cwd() });
  if (!gate.eligible) {
    console.log(JSON.stringify(gate));
    return { dispatched: false, gate };
  }
  if (worker && ((fingerprint && gate.fingerprint !== fingerprint) || (policy && gate.policyDigest !== policy))) {
    throw new Error('UI scope or trusted policy changed; restart controller');
  }
  const repository = (await api.request(`repos/${api.repository}`)).data;
  if ((options.githubRef ?? process.env.GITHUB_REF) !== `refs/heads/${repository.default_branch}` &&
      (options.eventName ?? process.env.GITHUB_EVENT_NAME) === 'workflow_dispatch') throw new Error('Dispatch allowed only from default branch');
  const inputs = { pr: String(pr), head: gate.head };
  if (worker) Object.assign(inputs, { fingerprint: gate.fingerprint, policy: gate.policyDigest, checklist });
  await api.request(`repos/${api.repository}/actions/workflows/${worker ? 'ui-verification-worker.yml' : 'ui-verification.lock.yml'}/dispatches`,
    { method: 'POST', body: JSON.stringify({ ref: repository.default_branch, inputs }) });
  console.log(`Dispatched ${worker ? 'hosted Windows worker' : 'gh-aw planning agent'} for PR ${pr} @ ${gate.head}`);
  return { dispatched: true, inputs, gate };
}

if (require.main === module) {
  const worker = process.env.UI_DISPATCH_WORKER === 'true';
  const items = worker ? JSON.parse(fs.readFileSync(process.env.GH_AW_AGENT_OUTPUT, 'utf8')).items : [];
  const matching = (items || []).filter(item => item.type === 'start_windows');
  if (worker && (matching.length !== 1 || typeof matching[0].checklist !== 'string')) {
    throw new Error('Exactly one structured start_windows checklist required');
  }
  const input = matching[0] || {};
  dispatch({ pr: Number(process.env.UI_PR), expectedHead: process.env.UI_HEAD || undefined, worker,
    fingerprint: process.env.UI_FINGERPRINT, policy: process.env.UI_POLICY,
    checklist: typeof input.checklist === 'string' ? input.checklist : '' })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { dispatch };
