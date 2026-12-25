// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { candidateEnvironment } from './process-environment.mjs';

test('filtered agent/bridge/driver environment preserves Framework MSBuild known-folder resolution without tokens', {
  skip: process.platform !== 'win32',
}, () => {
  const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ProcessEnvironment.ps1');
  const env = candidateEnvironment({
    ...process.env, COPILOT_GITHUB_TOKEN: 'TOKEN-SENTINEL', ACTIONS_RUNTIME_TOKEN: 'TOKEN-SENTINEL',
  });
  const command = `$ErrorActionPreference='Stop'; . '${helper.replaceAll("'", "''")}'; Remove-CandidateSecrets; ` +
    `$common=[Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData); ` +
    `[pscustomobject]@{common=$common;root=[IO.Path]::GetPathRoot($common);` +
    `token=$env:COPILOT_GITHUB_TOKEN;runtime=$env:ACTIONS_RUNTIME_TOKEN} | ConvertTo-Json -Compress`;
  const child = spawnSync(path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-Command', command], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const actual = JSON.parse(child.stdout.replace(/^\uFEFF/, ''));
  assert.equal(actual.common.toLowerCase(), process.env.ALLUSERSPROFILE.toLowerCase());
  assert.ok(actual.root);
  assert.ok(!actual.token);
  assert.ok(!actual.runtime);
});
