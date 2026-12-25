// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'CheckoutPaths.ps1');
const quote = value => `'${value.replaceAll("'", "''")}'`;

test('checkout permits its internal agent links but rejects escapes and linked work directories', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-checkout-links-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkout = path.join(dir, 'checkout');
  const agents = path.join(checkout, '.github', 'agents');
  const links = path.join(checkout, '.claude');
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(links);
  fs.symlinkSync(agents, path.join(links, 'agents'), process.platform === 'win32' ? 'junction' : 'dir');
  const check = (root, allow = false) => spawnSync('pwsh', ['-NoProfile', '-Command',
    `$ErrorActionPreference='Stop'; . ${quote(helper)}; Assert-CheckoutPaths -Root ${quote(root)} ${allow ? '-AllowInternalLinks' : ''}`],
  { encoding: 'utf8' });
  const valid = check(checkout, true);
  assert.equal(valid.status, 0, valid.stderr);
  assert.notEqual(check(checkout).status, 0);
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(links, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = check(checkout, true);
  assert.notEqual(escaped.status, 0);
  assert.match(escaped.stderr, /Link escapes checkout/);
});

test('startup failures still write a structured worker failure before provisioning', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-worker-startup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = path.join(path.dirname(helper), 'Invoke-WindowsUiWorker.ps1');
  const evidence = path.join(dir, 'evidence');
  const result = spawnSync('pwsh', ['-NoProfile', '-File', worker,
    '-GatePath', path.join(dir, 'missing-gate.json'), '-SourcePath', path.join(dir, 'candidate'),
    '-TrustedRoot', path.join(dir, 'trusted'), '-WorkRoot', path.join(dir, 'work'),
    '-CopilotPath', path.join(dir, 'missing-copilot.exe'), '-ResultPath', path.join(dir, 'receipt.json'),
    '-EvidencePath', evidence], { encoding: 'utf8', env: { ...process.env, COPILOT_GITHUB_TOKEN: '' } });
  assert.notEqual(result.status, 0);
  const failure = JSON.parse(fs.readFileSync(path.join(evidence, 'worker-failure.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(failure.status, 'BLOCKED');
  assert.match(failure.reason, /COPILOT_GITHUB_TOKEN/);
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'receipt.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(receipt.status, 'BLOCKED');
});
