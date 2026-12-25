// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.
'use strict';
const fs = require('node:fs');
const { API, evaluate } = require('./gate.cjs');
(async () => {
  const api = new API({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const pr = Number(process.env.UI_PR);
  const gate = await evaluate(api, pr, { root: process.cwd(), expectedHead: process.env.UI_HEAD });
  if (!gate.eligible) throw new Error(`Not admitted: ${gate.reason}`);
  const prefix = `repos/${api.repository}/pulls/${pr}`;
  const [{ data: pull }, files] = await Promise.all([api.request(prefix), api.pages(`${prefix}/files`)]);
  fs.writeFileSync('/tmp/gh-aw/ui-context.json', JSON.stringify({ gate,
    untrustedPR: { title: pull.title, body: pull.body, files: files.map(f => ({
      filename: f.filename, previous_filename: f.previous_filename, status: f.status, patch: f.patch,
    })) } }, null, 2));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
