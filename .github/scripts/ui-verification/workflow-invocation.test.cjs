// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Execute the actual workflow caller, not a second copy of its PowerShell.
// Only the heavy worker is replaced; its real environment filter still executes.
const workflow = fs.readFileSync(path.resolve(__dirname, '../../workflows/ui-verification-worker.yml'), 'utf8');
const live = workflow.slice(workflow.indexOf('      - name: Prepare tools, build essentials'));
const block = live.match(/        run: \|\r?\n([\s\S]*?)(?=\r?\n      - name:)/)[1]
  .split(/\r?\n/).map(line => line.replace(/^          /, '')).join('\n');
const collectionBlock = live.slice(live.indexOf('      - name: Stage explicit diagnostic allowlist'))
  .match(/        run: \|\r?\n([\s\S]*?)(?=\r?\n      - name:)/)[1]
  .split(/\r?\n/).map(line => line.replace(/^          /, '')).join('\n');
const environmentScript = path.join(__dirname, 'windows', 'ProcessEnvironment.ps1').replaceAll("'", "''");

for (const status of ['PASS', 'BLOCKED']) {
  test(`actual workflow stages ${status} evidence after real environment filtering without worker step outputs`, t => {
    const root = fs.mkdtempSync(path.resolve(__dirname, '../../..', 'pt-ui-caller-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const worker = path.join(root, 'trusted', '.github', 'scripts', 'ui-verification', 'windows', 'Invoke-WindowsUiWorker.ps1');
    fs.mkdirSync(path.dirname(worker), { recursive: true });
    const temp = path.join(root, 'temp');
    fs.mkdirSync(temp);
    fs.writeFileSync(worker, `
param([string]$GatePath,[string]$SourcePath,[string]$TrustedRoot,[string]$WorkRoot,[string]$CopilotPath,[string]$ResultPath,[string]$EvidencePath)
. '${environmentScript}'
Remove-CandidateSecrets
if ($env:GITHUB_OUTPUT) { throw 'Real environment filter was not applied' }
if ($env:COPILOT_GITHUB_TOKEN) { throw 'Candidate environment retained model token' }
$operation = Join-Path $EvidencePath 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
$null = New-Item -ItemType Directory -Path $operation -Force
'{"action":"ui"}' | Set-Content (Join-Path $operation 'request.json') -Encoding utf8NoBOM
'{"state":"completed","exitCode":${status === 'PASS' ? 0 : 23}}' | Set-Content (Join-Path $operation 'command.json') -Encoding utf8NoBOM
'fixture stdout' | Set-Content (Join-Path $operation 'stdout.log')
'fixture diagnostic stderr' | Set-Content (Join-Path $operation 'stderr.log')
@{status='${status}'; evidenceDirectory=$EvidencePath} |
  ConvertTo-Json | Set-Content -LiteralPath $ResultPath
`);
    fs.copyFileSync(path.join(__dirname, 'windows', 'collect-evidence.mjs'),
      path.join(path.dirname(worker), 'collect-evidence.mjs'));
    const caller = path.join(root, 'workflow-live.ps1');
    fs.writeFileSync(caller, block);
    const output = path.join(root, 'step-output');
    const options = { encoding: 'utf8', timeout: 30000,
      env: { ...process.env, RUNNER_TEMP: temp, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: output,
        COPILOT_GITHUB_TOKEN: 'synthetic-not-a-credential' } };
    const child = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', caller], options);
    assert.equal(child.error, undefined);
    assert.equal(child.status, status === 'PASS' ? 0 : 1, child.stdout + child.stderr);
    assert.equal(fs.existsSync(output), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'ui-worker-receipt.json'))).status, status);
    // A new Actions step gets its own runner environment. It must not depend on a
    // successful worker, mutable environment, receipt export or step-output channel.
    const collector = path.join(root, 'workflow-collect.ps1');
    fs.writeFileSync(collector, collectionBlock);
    const collected = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', collector], options);
    assert.equal(collected.status, 0, collected.stdout + collected.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(temp, 'ui-upload', 'collection.json')));
    assert.deepEqual(manifest.errors, []);
    assert.equal(manifest.files.length, 3);
    assert.equal(fs.existsSync(path.join(temp, 'ui-upload', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'request.json')), false);
  });
}
