// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, 'workflows', file), 'utf8').replaceAll('\r\n', '\n');
const controller = read('ui-verification-controller.yml');
const observer = read('ui-verification-observer.yml');
const worker = read('ui-verification-worker.yml');
const source = read('ui-verification.md');
const lock = read('ui-verification.lock.yml');
const admission = fs.readFileSync(path.join(__dirname, 'worker-admission.cjs'), 'utf8');
test('no issue-comment or unsupported thread-resolved Actions trigger', () => {
  for (const workflow of [controller, observer, worker, source]) {
    assert.doesNotMatch(workflow, /^\s*(?:issue_comment|pull_request_review_thread):/m);
  }
  assert.match(observer, /pull_request_review:/);
  assert.match(observer, /pull_request_review:\n\s+types: \[submitted, edited, dismissed\]/);
  assert.match(observer, /permissions: \{\}/);
  assert.doesNotMatch(observer, /uses:|checkout/);
  assert.match(controller, /workflow_run:/);
});
test('metadata controller only uses trusted checkout and never builds candidate', () => {
  assert.match(controller, /ref: \$\{\{ github.event.repository.default_branch \}\}/);
  assert.doesNotMatch(controller, /pull_request\.head.*ref:|build\.ps1|run:.*(?:msbuild|copilot|PowerToys\.exe)/i);
  assert.match(controller, /persist-credentials: false/);
});
test('CI completion and status wakeups cover Actions and external checks without UI workflow loops', () => {
  assert.match(controller, /workflow_run:\n\s+workflows: \['\*'\]\n\s+types: \[completed\]/);
  assert.match(controller, /check_run:\n\s+types: \[completed\]/);
  assert.match(controller, /check_suite:\n\s+types: \[completed\]/);
  assert.match(controller, /^\s+status:/m);
  for (const name of ['UI verification admission', 'Agentic UI verification plan', 'Hosted Windows live UI verification']) {
    assert.ok(controller.includes(`github.event.workflow_run.name != '${name}'`));
  }
});
test('manual planning dispatch revalidates before engine activation', () => {
  assert.match(source, /needs: \[preflight\]/);
  assert.match(source, /if: needs.preflight.outputs.eligible == 'true'/);
  assert.match(lock, /pre_activation:[\s\S]*?needs:.*preflight/);
  assert.match(source, /--head "\$UI_HEAD"/);
});
test('Windows allocation and final success require full revalidation', () => {
  assert.match(worker, /if: needs.admission.outputs.eligible == 'true'/);
  assert.match(worker, /run: node .github\/scripts\/ui-verification\/worker-admission.cjs/);
  assert.match(worker, /worker-admission.cjs --attest/);
  assert.match(admission, /checkReuse: !receipt/);
  assert.equal((worker.match(/name: ui-success-v1-/g) || []).length, 1);
  assert.match(worker, /attest:[\s\S]*?needs: \[admission, windows\][\s\S]*?name: ui-success-v1-/);
  assert.match(admission, /receipt\.status !== 'PASS'/);
  assert.match(admission, /receipt\.cleanupErrors\.length/);
});
test('hosted worker provisions missing tools and scopes model auth to the trusted agent entry', () => {
  assert.match(worker, /runs-on: windows-2025-vs2026/);
  assert.doesNotMatch(worker, /self-hosted|Hyper-V|BaseVhd|GUEST_PASSWORD|GUEST_ADMIN/);
  assert.match(worker, /environment: powertoys-ui-verification/);
  assert.match(worker, /SourcePath "\$env:GITHUB_WORKSPACE\\candidate"/);
  assert.match(worker, /TrustedRoot "\$env:GITHUB_WORKSPACE\\trusted"/);
  assert.doesNotMatch(worker, /working-directory: candidate|run:.*candidate/i);
  assert.match(worker, /global-json-file: candidate\/global.json/);
  assert.match(worker, /actions\/setup-dotnet@[a-f0-9]{40}/);
  assert.match(worker, /@github\/copilot@1\.0\.127-2/);
  assert.equal((worker.match(/COPILOT_GITHUB_TOKEN: \$\{\{ secrets\.COPILOT_GITHUB_TOKEN \|\| github\.token \}\}/g) || []).length, 1);
  const windowsJob = worker.split('\n  windows:')[1].split('\n  attest:')[0];
  assert.match(windowsJob, /permissions:\n\s+contents: read\n\s+actions: read\n\s+copilot-requests: write/);
  assert.doesNotMatch(worker.split('\n  windows:')[0], /copilot-requests:/);
  assert.equal((worker.match(/persist-credentials: false/g) || []).length, 5);
});
test('diagnostic staging/upload survive a failing or timed-out worker without broad work/home globs', () => {
  assert.match(worker, /id: live\n\s+timeout-minutes: 80/);
  assert.match(worker, /-EvidencePath "\$env:RUNNER_TEMP\\ui-evidence"/);
  assert.match(worker, /name: Stage explicit diagnostic allowlist[^\n]*\n\s+if: always\(\)/);
  assert.match(worker, /name: Keep structured UI evidence[^\n]*\n\s+if: always\(\)/);
  assert.match(worker, /collect-evidence\.mjs"[\s\S]*?"\$env:RUNNER_TEMP\\ui-evidence" "\$env:RUNNER_TEMP\\ui-upload"/);
  assert.match(worker, /path: \$\{\{ runner.temp \}\}\/ui-upload\//);
  assert.doesNotMatch(worker, /steps\.live\.outputs\.evidence|evidence \}\}\/\*|path:.*(?:ui-live|copilot-home)/);
});
test('safe-output dispatch requires detection acceptance, not only successful planner', () => {
  assert.match(source, /if: needs.detection.result == 'success' && needs.detection.outputs.detection_success == 'true'/);
  assert.match(lock, /start_windows:[\s\S]*?detection_success == 'true'/);
  assert.match(source, /UI_DISPATCH_WORKER: "true"/);
});
test('authored action uses are immutable full SHA pins', () => {
  for (const workflow of [controller, observer, worker, source]) {
    for (const [, ref] of workflow.matchAll(/uses:\s+([^\s#]+)/g)) assert.match(ref, /@[a-f0-9]{40}$/);
  }
});
test('PR review publication survives failed UI execution and keeps upload credentials off the candidate runner', () => {
  const report = worker.split('\n  report:')[1];
  assert.match(report, /needs: \[admission, windows, attest\]/);
  assert.match(report, /if: always\(\) && needs.admission.outputs.eligible == 'true'/);
  assert.match(report, /pull-requests: write/);
  assert.match(report, /ref: \$\{\{ needs.admission.outputs.base \}\}/);
  assert.match(report, /UI_WINDOWS_RESULT: \$\{\{ needs.windows.result \}\}/);
  assert.match(report, /UI_ATTEST_RESULT: \$\{\{ needs.attest.result \}\}/);
  assert.match(report, /UI_MEDIA_UPLOAD_TOKEN: \$\{\{ secrets.UI_MEDIA_UPLOAD_TOKEN \}\}/);
  assert.doesNotMatch(worker.split('\n  report:')[0], /UI_MEDIA_UPLOAD_TOKEN/);
});
