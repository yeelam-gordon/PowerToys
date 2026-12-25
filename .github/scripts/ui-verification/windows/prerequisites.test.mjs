// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'WorkerPrerequisites.ps1');
const quote = value => `'${value.replaceAll("'", "''")}'`;

test('hosted x64 setup derives the actual SDK and excludes unrelated ARM64/developer workloads', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-worker-prereqs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const evaluate = sdk => {
    fs.writeFileSync(path.join(dir, 'Cpp.Build.props'),
      `<Project><PropertyGroup Label="Globals"><WindowsTargetPlatformVersion>${sdk}</WindowsTargetPlatformVersion></PropertyGroup></Project>`);
    return spawnSync('pwsh', ['-NoProfile', '-Command',
      `$ErrorActionPreference='Stop'; . ${quote(helper)}; @(Get-WorkerVisualStudioComponents -TrustedRoot ${quote(dir)}) | ConvertTo-Json -Compress`],
    { encoding: 'utf8' });
  };
  const valid = evaluate('10.0.26100.0');
  assert.equal(valid.status, 0, valid.stderr);
  const components = JSON.parse(valid.stdout);
  assert.ok(components.includes('Microsoft.VisualStudio.Component.Windows11SDK.26100'));
  assert.ok(components.includes('Microsoft.VisualStudio.Component.VC.Tools.x86.x64'));
  assert.ok(components.includes('Microsoft.VisualStudio.Component.VC.ATL'));
  assert.ok(components.every(component => !/ARM64|22621|Universal/.test(component)));
  const future = evaluate('10.0.28000.0');
  assert.equal(future.status, 0, future.stderr);
  assert.ok(JSON.parse(future.stdout).includes('Microsoft.VisualStudio.Component.Windows11SDK.28000'));
  const invalid = evaluate('unresolved-property');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported trusted Windows SDK/);
});
