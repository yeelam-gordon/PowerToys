// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copilotLaunch } from './cli-launch.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));

test('native CLI is direct; unsupported shell/script entrypoints are rejected', () => {
  assert.deepEqual(copilotLaunch('C:\\tools\\copilot.exe'), { command: 'C:\\tools\\copilot.exe', args: [] });
  assert.throws(() => copilotLaunch('C:\\tools\\copilot.ps1'));
  assert.throws(() => copilotLaunch('C:\\tools\\other.cmd'));
});

test('official npm shim resolves contained package entry without executing shim; escape/name mismatch rejected', t => {
  const dir = fs.mkdtempSync(path.join(root, '..', '..', '..', '..', '.windows-cli-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'node_modules', '.bin');
  const pkg = path.join(dir, 'node_modules', '@github', 'copilot');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(pkg, { recursive: true });
  const shim = path.join(binDir, 'copilot.cmd');
  const entry = path.join(pkg, 'index.js');
  fs.writeFileSync(shim, 'THIS SHIM MUST NEVER EXECUTE');
  fs.writeFileSync(entry, '// trusted entry fixture; never executed');
  const manifest = { name: '@github/copilot', version: '1.0.127-2', bin: { copilot: 'index.js' } };
  const manifestPath = path.join(pkg, 'package.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.deepEqual(copilotLaunch(shim), { command: process.execPath, args: [fs.realpathSync(entry)], version: '1.0.127-2' });
  fs.writeFileSync(path.join(dir, 'outside.js'), '// not an entry');
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, bin: { copilot: '../../../outside.js' } }));
  assert.throws(() => copilotLaunch(shim), /escapes/);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: 'not-official' }));
  assert.throws(() => copilotLaunch(shim), /official/);
});
