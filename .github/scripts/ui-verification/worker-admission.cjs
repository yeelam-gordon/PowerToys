// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { API, evaluate } = require('./gate.cjs');

async function admitWorker(api, inputs, { root, trustedSha, receipt } = {}) {
  const pr = Number(inputs.pr);
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('Invalid worker PR number');
  const gate = await evaluate(api, pr, { root, expectedHead: inputs.head, checkReuse: !receipt });
  if (!gate.eligible) {
    if (receipt) throw new Error(`Final admission failed: ${gate.reason}`);
    return gate;
  }
  if (gate.fingerprint !== inputs.fingerprint || gate.policyDigest !== inputs.policy) {
    throw new Error('Worker UI fingerprint or trusted policy changed');
  }
  if (gate.base !== trustedSha) throw new Error('Trusted base moved; restart admission');
  if (receipt) {
    if (receipt.status !== 'PASS' || receipt.head !== gate.head || receipt.base !== gate.base ||
        receipt.pr !== gate.pr || receipt.uiFingerprint !== gate.fingerprint ||
        !Array.isArray(receipt.cleanupErrors) || receipt.cleanupErrors.length) {
      throw new Error('Invalid/stale worker receipt');
    }
  } else {
    if (typeof inputs.checklist !== 'string' || !inputs.checklist.length || inputs.checklist.length > 16000) {
      throw new Error('Missing/oversized checklist');
    }
    gate.checklist = inputs.checklist;
  }
  gate.trustedSha = trustedSha;
  return gate;
}

if (require.main === module) {
  (async () => {
    const api = new API({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
    const final = process.argv.includes('--attest');
    const receipt = final ? JSON.parse(fs.readFileSync(path.join(process.env.RUNNER_TEMP, 'ui-worker-receipt.json'), 'utf8')) : undefined;
    const gate = await admitWorker(api, {
      pr: process.env.UI_PR, head: process.env.UI_HEAD, fingerprint: process.env.UI_FINGERPRINT,
      policy: process.env.UI_POLICY, checklist: process.env.UI_CHECKLIST,
    }, { root: process.cwd(), trustedSha: process.env.GITHUB_SHA, receipt });
    fs.writeFileSync(path.join(process.env.RUNNER_TEMP, final ? 'ui-success.json' : 'ui-gate.json'), JSON.stringify(gate));
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,
      `eligible=${gate.eligible}\nhead=${gate.head || ''}\nbase=${gate.base || ''}\n`);
    console.log(JSON.stringify({ eligible: gate.eligible, reason: gate.reason }));
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { admitWorker };
