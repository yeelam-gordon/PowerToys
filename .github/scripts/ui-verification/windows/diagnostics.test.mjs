// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
// Real PowerShell driver + harmless Node fake CLI; no desktop, model, install or product build.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectEvidence } from './collect-evidence.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-diagnostics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'candidate');
  const evidence = path.join(dir, 'evidence');
  fs.mkdirSync(source); fs.mkdirSync(evidence);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ sourceRoot: source, trustedRoot: dir, outputRoot: evidence,
    winappPath: process.execPath, pwsh: 'pwsh.exe' }));
  fs.mkdirSync(path.join(source, 'tools', 'build'), { recursive: true });
  fs.writeFileSync(path.join(source, 'tools', 'build', 'build-essentials.ps1'), `
    param([string]$Platform, [string]$Configuration)
    [Console]::Out.WriteLine('actual fixture stdout')
    [Console]::Error.WriteLine('actual fixture diagnostic stderr')
    while ($true) { Start-Sleep -Seconds 1 }
  `);
  // Node consumes candidate/ui as a script. It only emits fixture text and a tiny fake PNG.
  fs.writeFileSync(path.join(source, 'ui'), `
    const fs = require('node:fs');
    if (!process.argv.includes('--verbose')) process.exit(91);
    process.stdout.write('actual fixture stdout\\n');
    process.stderr.write('actual fixture diagnostic stderr\\n');
    if (process.argv[2] === 'screenshot') {
      fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], Buffer.from('89504e470d0a1a0a01', 'hex'));
    }
    if (process.argv.includes('hang')) setInterval(() => {}, 1000);
    else process.exit(process.argv.includes('fail') ? 23 : 0);
  `);
  function invoke(mode, action = 'ui') {
    const receiptId = crypto.randomUUID();
    const request = { receiptId, action, args: ['screenshot', '-a', '4123', mode] };
    const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-File', path.join(root, 'Invoke-LocalOperation.ps1'),
      '-ConfigPath', config, '-RequestBase64', Buffer.from(JSON.stringify(request)).toString('base64')],
    { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr += b; });
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    return { child, closed, receiptId, operation: path.join(evidence, receiptId) };
  }
  return { dir, source, evidence, invoke, upload: path.join(dir, 'upload') };
}

for (const mode of ['pass', 'fail']) {
  test(`native stdout/stderr/exit/timing and screenshot collected after ${mode}`, { timeout: 20000 }, async t => {
    const f = fixture(t);
    const call = f.invoke(mode);
    const result = await call.closed;
    assert.equal(result.code, 0, result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.exitCode, mode === 'pass' ? 0 : 1);
    if (mode === 'fail') assert.match(response.output, /Command exited 23/);
    const command = JSON.parse(fs.readFileSync(path.join(call.operation, 'command.json')));
    assert.equal(command.exitCode, mode === 'pass' ? 0 : 23);
    assert.equal(command.state, 'completed');
    assert.ok(command.durationMs >= 0);
    assert.ok(Date.parse(command.endedAt) >= Date.parse(command.startedAt));
    assert.equal(fs.readFileSync(path.join(call.operation, 'stdout.log'), 'utf8'), 'actual fixture stdout\n');
    assert.equal(fs.readFileSync(path.join(call.operation, 'stderr.log'), 'utf8'), 'actual fixture diagnostic stderr\n');
    const manifest = collectEvidence(f.evidence, f.upload);
    assert.deepEqual(manifest.errors, []);
    assert.ok(manifest.files.some(x => x.path === `${call.receiptId}/screenshot.png`));
    assert.ok(manifest.files.some(x => x.path === `${call.receiptId}/command.json`));
    assert.equal(fs.existsSync(path.join(f.upload, call.receiptId, 'request.json')), false);
    assert.equal(fs.existsSync(path.join(f.upload, call.receiptId, 'response.json')), false);
  });
}

for (const action of ['ui', 'essentials']) {
test(`hard timeout retains ${action} native streams and reports unknown exit, never fabricated success`, { timeout: 20000 }, async t => {
  const f = fixture(t);
  const call = f.invoke('hang', action);
  let closed = false;
  call.closed.finally(() => { closed = true; });
  const kill = () => {
    if (!closed) execFileSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(call.child.pid), '/T', '/F'], { stdio: 'ignore' });
  };
  t.after(kill);
  // Wait only on fake CLI output, never a desktop. The same PID-tree termination is used by the bridge.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const file = path.join(call.operation, 'stderr.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 0) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(fs.statSync(path.join(call.operation, 'stderr.log')).size > 0);
  kill();
  const result = await call.closed;
  assert.notEqual(result.code, 0);
  const manifest = collectEvidence(f.evidence, f.upload);
  assert.deepEqual(manifest.errors, []);
  assert.deepEqual(manifest.interrupted, [call.receiptId]);
  const command = JSON.parse(fs.readFileSync(path.join(f.upload, call.receiptId, 'command.json')));
  assert.equal(command.exitCode, null);
  assert.equal(command.state, 'interrupted');
  assert.match(fs.readFileSync(path.join(f.upload, call.receiptId, 'stdout.log'), 'utf8'), /actual fixture stdout/);
});
}

test('upload inventory excludes homes/config/source/scripts and arbitrary log/json files; retains build/test errors', t => {
  const f = fixture(t);
  const buildId = crypto.randomUUID();
  const scriptId = crypto.randomUUID();
  for (const [id, action] of [[buildId, 'build'], [scriptId, 'powershell']]) {
    fs.mkdirSync(path.join(f.evidence, id));
    fs.writeFileSync(path.join(f.evidence, id, 'request.json'), JSON.stringify({ action, script: 'SOURCE-SENTINEL' }));
    for (const name of ['stdout.log', 'stderr.log', 'build-errors.0.log', 'tests.trx', 'arbitrary.log', 'private.json', 'agent-script.ps1']) {
      fs.writeFileSync(path.join(f.evidence, id, name), 'fixture diagnostic');
    }
    fs.writeFileSync(path.join(f.evidence, id, 'command.json'), '{"state":"completed","exitCode":1}');
  }
  fs.mkdirSync(path.join(f.evidence, 'copilot-home'));
  fs.writeFileSync(path.join(f.evidence, 'copilot-home', 'session.json'), 'SECRET-SENTINEL');
  for (const name of ['mcp.json', 'copilot.jsonl', 'copilot.stderr.log', 'source.json', 'config.json']) {
    fs.writeFileSync(path.join(f.evidence, name), 'SECRET-SENTINEL');
  }
  const manifest = collectEvidence(f.evidence, f.upload);
  assert.deepEqual(manifest.errors, []);
  assert.deepEqual(manifest.files.map(x => x.path).sort(), [
    `${buildId}/command.json`, `${buildId}/build-errors.0.log`, `${buildId}/stderr.log`, `${buildId}/stdout.log`, `${buildId}/tests.trx`,
  ].sort());
  for (const item of manifest.files) {
    assert.match(item.sha256, /^[a-f0-9]{64}$/);
    assert.equal(fs.readFileSync(path.join(f.upload, item.path), 'utf8').includes('SENTINEL'), false);
  }
  assert.throws(() => collectEvidence(f.evidence, f.upload), /EEXIST/);
});

test('collection problems are explicit and preserve independently available original failure evidence', t => {
  const f = fixture(t);
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(f.evidence, id));
  fs.writeFileSync(path.join(f.evidence, 'worker-failure.json'), '{"reason":"original test failure"}');
  fs.writeFileSync(path.join(f.evidence, id, 'request.json'), '{"action":"ui"}');
  fs.writeFileSync(path.join(f.evidence, id, 'screenshot.png'), 'not PNG');
  const manifest = collectEvidence(f.evidence, f.upload);
  assert.ok(manifest.errors.some(e => /not PNG/.test(e.error)));
  assert.ok(manifest.errors.some(e => /Expected command diagnostic missing/.test(e.error)));
  assert.match(fs.readFileSync(path.join(f.upload, 'worker-failure.json'), 'utf8'), /original test failure/);
  assert.equal(fs.existsSync(path.join(f.upload, id, 'screenshot.png')), false);
});
