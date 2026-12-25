// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
// Run: node --test .github\scripts\ui-verification\windows\integration.test.mjs
// Real MCP/PowerShell transport/driver and disk IO; candidate build/test processes and UI are mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
const references = ['SKILL.md', 'references\\scenarios\\index.md', 'references\\scenarios\\pr-validation.md',
  'references\\winapp-ui-testing.md', 'references\\pre-flight.md', 'references\\reporting-format.md',
  'references\\environment-setup.md', 'references\\modules\\README.md'];

async function fixture(t, mode = 'pass') {
  // Keep runtime files outside the hashed trusted-policy directory.
  const dir = fs.mkdtempSync(path.join(root, '..', '..', '..', '..', '.windows-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const sub of ['candidate\\x64\\Debug', 'output']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.writeFileSync(path.join(dir, 'candidate\\x64\\Debug\\App.exe'), '');
  fs.mkdirSync(path.join(dir, 'candidate', 'src'));
  fs.writeFileSync(path.join(dir, 'candidate', 'src', 'Control.xaml'), 'SOURCE-CONTENT-SENTINEL');
  const gate = { version: 1, eligible: true, head: 'a'.repeat(40), base: 'b'.repeat(40), pr: 123,
    uiFingerprint: 'c'.repeat(64), directPaths: ['src\\Control.xaml'],
    targets: [{ name: 'App', projects: ['src\\App.csproj'], testProjects: ['src\\Tests.csproj'],
      executables: ['App.exe'], directPaths: ['src\\Control.xaml'] }] };
  const gatePath = path.join(dir, 'gate.json');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(gatePath, JSON.stringify(gate));
  fs.writeFileSync(configPath, JSON.stringify({ gatePath, trustedRoot: dir, outputRoot: path.join(dir, 'output'),
    sourceRoot: path.join(dir, 'candidate'), pwsh: 'Invoke-FixturePowerShell', winappPath: process.execPath }));
  fs.writeFileSync(path.join(dir, 'candidate', 'ui'), `
    const fs = require('node:fs');
    if (process.env.COPILOT_GITHUB_TOKEN || process.env.ACTIONS_RUNTIME_TOKEN) process.exit(90);
    if (!process.argv.includes('--verbose') || !process.argv.includes('4123')) process.exit(91);
    if (process.argv[2] === 'screenshot') {
      fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], Buffer.from('89504e470d0a1a0a01', 'hex'));
    }
    process.stderr.write('native diagnostic warning\\n');
    process.stdout.write('Preview\\n');
    process.exit(${mode === 'ui-failed' ? 23 : 0});
  `);
  for (const reference of references) {
    const filename = path.join(dir, '.github', 'skills', 'powertoys-verification', reference);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, 'Trusted fixture reference');
  }
  const child = spawn(process.execPath, [path.join(root, 'integration-bridge.fixture.mjs'), configPath, dir, mode]);
  t.after(() => child.kill());
  let id = 0, errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false, errors);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  assert.equal((await rpc('initialize', {})).serverInfo.name, 'windows_ui');
  assert.equal((await rpc('tools/list', {})).tools[0].name, 'operation');
  const call = async args => {
    const result = await rpc('tools/call', { name: 'operation', arguments: args });
    const receipt = result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    if (receipt.exitCode === 0 && (args.action === 'annotate' || (args.action === 'ui' && args.args[0] === 'screenshot'))) {
      assert.equal(result.content[1]?.type, 'image');
      assert.equal(result.content[1]?.mimeType, 'image/png');
    }
    return receipt;
  };
  const essentials = async () => call({ action: 'essentials' });
  const build = async project => call({ action: 'build', target: 'App', project });
  const prepared = async () => {
    const receipt = await essentials();
    assert.equal(receipt.exitCode, 0, receipt.output);
    for (const project of ['src\\App.csproj', 'src\\Tests.csproj']) {
      const receipt = await build(project);
      assert.equal(receipt.exitCode, 0, receipt.output);
    }
  };
  return { dir, gate, call, essentials, build, prepared };
}

test('stdio MCP composes actual local transport/driver essentials/build/MTP/launch/UI/artifact with clean child env', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  assert.match((await f.build('src\\App.csproj')).error, /essentials first/);
  const rejection = JSON.parse(fs.readFileSync(path.join(f.dir, 'output', 'operation-errors.jsonl'), 'utf8'));
  assert.equal(rejection.action, 'build');
  assert.match(rejection.error, /essentials first/);
  assert.deepEqual(Object.keys(rejection).sort(), ['action', 'at', 'error']);
  await f.prepared();
  const tests = await f.call({ action: 'test', target: 'App', project: 'src\\Tests.csproj', assembly: 'x64\\Debug\\Tests.exe' });
  assert.equal(tests.exitCode, 0, tests.output);
  assert.equal(tests.data.passedTests, 2);
  const launch = await f.call({ action: 'launch', target: 'App', executable: 'x64\\Debug\\App.exe' });
  assert.equal(launch.exitCode, 0, launch.output);
  assert.equal(launch.data.appPid, 4123);
  assert.equal(launch.data.ready, true);
  assert.equal((await f.call({ action: 'record_start', target: 'App', appPid: launch.data.appPid })).exitCode, 0);
  const evidence = [];
  for (const verb of ['inspect', 'invoke', 'get-value', 'screenshot']) {
    const receipt = await f.call({ action: 'ui', target: 'App', args: [verb, '-a', '4123'] });
    assert.equal(receipt.exitCode, 0, receipt.output);
    assert.match(receipt.output, /Preview/);
    if (['get-value', 'screenshot'].includes(verb)) evidence.push(receipt.id);
    if (verb === 'screenshot') {
      assert.equal(receipt.artifacts[0].bytes, 9);
      assert.match(receipt.artifacts[0].sha256, /^[a-f0-9]{64}$/);
    }
  }
  const video = await f.call({ action: 'record_stop', target: 'App' });
  assert.equal(video.exitCode, 0, video.output);
  const story = await f.call({ action: 'annotate', target: 'App', screenshotReceipt: evidence[1],
    title: 'Preview opened', actionText: 'Invoke OpenButton', expected: 'Preview', observed: 'Preview',
    highlights: [{ x: 0, y: 0, width: 1, height: 1, label: 'Preview state' }] });
  assert.equal(story.exitCode, 0, story.output);
  evidence.push(video.id, story.id);
  assert.match((await f.call({ action: 'ui', target: 'App', args: ['inspect', '-a', '9999'] })).error, /ready launch PID/);
  for (const reference of references) assert.equal((await f.call({ action: 'reference', path: reference })).exitCode, 0);
  const result = { status: 'PASS', head: f.gate.head, base: f.gate.base, pr: f.gate.pr, uiFingerprint: f.gate.uiFingerprint,
    targets: [{ name: 'App', status: 'PASS', items: [{ status: 'PASS', claim: 'Preview opened',
      expected: 'Preview', observed: 'Preview', directPaths: ['src\\Control.xaml'], receipts: evidence }] }] };
  assert.deepEqual(await f.call({ action: 'submit', result }), { sealed: true, status: 'PASS' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'output', 'agent-result.json'), 'utf8')).status, 'PASS');
  assert.match((await f.call({ action: 'essentials' })).error, /already sealed/);
  assert.equal(fs.readFileSync(path.join(f.dir, 'output', 'receipts.jsonl'), 'utf8').trim().split('\n').length, 20);
});

test('nonzero candidate build cannot unlock launch', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'build-failed');
  assert.equal((await f.essentials()).exitCode, 0);
  const failed = await f.build('src\\App.csproj');
  assert.equal(failed.exitCode, 1);
  assert.match(failed.output, /exited 7/);
  assert.match((await f.call({ action: 'launch', target: 'App', executable: 'x64\\Debug\\App.exe' })).error, /Build required/);
});

test('stale response identity is rejected by actual transport', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'stale-response');
  const receipt = await f.essentials();
  assert.equal(receipt.exitCode, -1);
  assert.match(receipt.output, /stale response/);
});

test('pre-existing passing TRX cannot replace missing current test output', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'stale-trx');
  await f.prepared();
  const receipt = await f.call({ action: 'test', target: 'App', project: 'src\\Tests.csproj', assembly: 'x64\\Debug\\Tests.exe' });
  assert.equal(receipt.exitCode, 1);
  assert.match(receipt.output, /tests.trx/);
  assert.equal(fs.existsSync(path.join(f.dir, 'output', receipt.id, 'tests.trx')), false);
});

test('failing UI preserves actual native exit and diagnostics without accepting success', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'ui-failed');
  await f.prepared();
  await f.call({ action: 'launch', target: 'App', executable: 'x64\\Debug\\App.exe' });
  const receipt = await f.call({ action: 'ui', target: 'App', args: ['screenshot', '-a', '4123'] });
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.command.exitCode, 23);
  assert.match(receipt.output, /Command exited 23/);
  assert.match(receipt.output, /native diagnostic warning/);
  assert.ok(fs.existsSync(path.join(f.dir, 'output', receipt.id, 'screenshot.png')));
});

test('source and arbitrary script content/output never enter persisted upload receipts', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const source = await f.call({ action: 'read_source', path: 'src\\Control.xaml' });
  assert.equal(source.output, 'SOURCE-CONTENT-SENTINEL');
  await f.prepared();
  const script = await f.call({ action: 'powershell', target: 'App', script: "'SOURCE-SCRIPT-SENTINEL'" });
  assert.match(script.output, /SOURCE-OUTPUT-SENTINEL/);
  for (const name of ['commands.jsonl', 'receipts.jsonl']) {
    const text = fs.readFileSync(path.join(f.dir, 'output', name), 'utf8');
    assert.doesNotMatch(text, /SOURCE-(CONTENT|SCRIPT|OUTPUT)-SENTINEL/);
    for (const line of text.trim().split('\n')) assert.ok(JSON.parse(line).request);
  }
});
