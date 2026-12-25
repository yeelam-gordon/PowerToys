// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGate, relativePath, validateAction, assertReady as ready, validateResult as verdict } from './contracts.mjs';
const sourceRoot = 'C:\\runner\\candidate';
const assertReady = (...args) => ready(...args, sourceRoot);
const validateResult = (...args) => verdict(...args, sourceRoot);

function fixture() {
  const gate = validateGate({
    version: 1, eligible: true, head: 'a'.repeat(40), base: 'b'.repeat(40), pr: 123,
    uiFingerprint: 'c'.repeat(64), directPaths: ['src/modules/peek/Control.xaml'],
    targets: [{ name: 'Peek', projects: ['src/modules/peek/Peek.csproj'],
      directPaths: ['src/modules/peek/Control.xaml'],
      testProjects: ['src/modules/peek/Peek.UITests.csproj'], executables: ['PowerToys.Peek.exe'] }],
  });
  const receipts = [];
  function add(request, data = {}, output = '') {
    const receipt = { id: `receipt-${receipts.length}`, request: validateAction(request, gate), exitCode: 0, data, output };
    assertReady(receipt.request, receipts, gate);
    receipts.push(receipt);
    return receipt;
  }
  for (const reference of ['SKILL.md', 'references\\scenarios\\index.md', 'references\\scenarios\\pr-validation.md',
    'references\\winapp-ui-testing.md', 'references\\pre-flight.md', 'references\\reporting-format.md',
    'references\\environment-setup.md', 'references\\modules\\README.md']) add({ action: 'reference', path: reference });
  add({ action: 'essentials' });
  for (const project of [...gate.targets[0].projects, ...gate.targets[0].testProjects]) add({ action: 'build', target: 'Peek', project },
    { projectTargetPath: `${sourceRoot}\\x64\\Debug\\${project.endsWith('UITests.csproj') ? 'Peek.UITests.dll' : 'PowerToys.Peek.dll'}` });
  add({ action: 'test', target: 'Peek', project: gate.targets[0].testProjects[0], assembly: 'x64\\Debug\\Peek.UITests.exe' },
    { passedTests: 2, failedTests: 0, skippedTests: 0 });
  add({ action: 'launch', target: 'Peek', executable: 'x64\\Debug\\PowerToys.Peek.exe' },
    { appPid: 123, executable: `${sourceRoot}\\x64\\Debug\\PowerToys.Peek.exe`, ready: true });
  const recording = add({ action: 'record_start', target: 'Peek', appPid: 123 }, { appPid: 123 });
  add({ action: 'ui', target: 'Peek', args: ['inspect', '-a', '123'] });
  add({ action: 'ui', target: 'Peek', args: ['invoke', 'OpenButton', '-a', '123'] });
  const assertion = add({ action: 'ui', target: 'Peek', args: ['wait-for', 'Title', '-a', '123', '--value', 'Preview'] });
  const screenshot = add({ action: 'ui', target: 'Peek', args: ['screenshot', '-a', '123'] });
  screenshot.artifacts = [{ name: 'screenshot.png', bytes: 100, sha256: 'd'.repeat(64) }];
  const video = add({ action: 'record_stop', target: 'Peek' }, {
    startReceiptId: recording.id, appPid: 123, frames: 40, elapsedMs: 5000, width: 1280, height: 900, codec: 'h264',
  });
  video.artifacts = [{ name: 'recording.mp4', bytes: 1000, sha256: 'e'.repeat(64) }];
  const story = add({ action: 'annotate', target: 'Peek', screenshotReceipt: screenshot.id,
    title: 'Preview opens', actionText: 'Invoke OpenButton', expected: 'Preview', observed: 'Title is Preview',
    highlights: [{ x: 10, y: 20, width: 100, height: 30, label: 'Preview heading' }] },
  { screenshotReceipt: screenshot.id, sourceSha256: 'd'.repeat(64),
    title: 'Preview opens', expected: 'Preview', observed: 'Title is Preview' });
  story.artifacts = [{ name: 'annotated.png', bytes: 200, sha256: 'f'.repeat(64) }];
  const result = {
    status: 'PASS', head: gate.head, base: gate.base, pr: gate.pr, uiFingerprint: gate.uiFingerprint,
    targets: [{ name: 'Peek', status: 'PASS', items: [{ claim: 'Preview opens', status: 'PASS',
      directPaths: gate.targets[0].directPaths,
      expected: 'Preview', observed: 'Title is Preview', receipts: [assertion.id, screenshot.id, story.id, video.id] }] }],
  };
  return { gate, receipts, result };
}

test('accepts complete scoped build, test and live UI receipts', () => {
  const { gate, receipts, result } = fixture();
  assert.equal(validateResult(gate, receipts, result).status, 'PASS');
});

test('rejects unsafe Windows paths and solution builds', () => {
  for (const value of ['..\\secret', 'C:\\host', '\\\\host\\share', 'a:stream', 'a\\..\\b',
    'a\\NUL.txt', 'a\\foo.\\b', 'a\\foo \\b', 'a\\x\n.ps1']) assert.throws(() => relativePath(value));
  const { gate } = fixture();
  gate.targets[0].projects = ['PowerToys.slnx'];
  assert.throws(() => validateGate(gate), /individual project/);
});

test('rejects duplicate targets, ineligible gates, and absent launch mapping', () => {
  const { gate } = fixture();
  assert.throws(() => validateGate({ ...gate, eligible: false }));
  assert.throws(() => validateGate({ ...gate, targets: [...gate.targets, gate.targets[0]] }));
  delete gate.targets[0].executables;
  assert.throws(() => validateGate(gate), /executables/);
});

test('rejects unscoped operations, host launch paths and fake UI help', () => {
  const { gate } = fixture();
  for (const operation of [
    { action: 'build', target: 'Peek', project: 'src/other/Other.csproj' },
    { action: 'powershell', target: 'Unknown', script: 'Get-Date' },
    { action: 'launch', target: 'Peek', executable: 'C:\\Windows\\notepad.exe' },
    { action: 'launch', target: 'Peek', executable: 'x64\\Debug\\Other.exe' },
    { action: 'ui', target: 'Peek', args: ['inspect', '--help', '-a', '123'] },
    { action: 'ui', target: 'Peek', args: ['inspect', '-a', '123', '-a', '999'] },
    { action: 'ui', target: 'Peek', args: ['inspect', '-a', '123', '--app=999'] },
    { action: 'ui', target: 'Peek', args: ['screenshot', '-a', '123', '-o', 'C:\\host.png'] },
    { action: 'scope', script: 'host code' },
  ]) assert.throws(() => validateAction(operation, gate));
});

test('requires essentials before project execution and ready exact PID before UI', () => {
  const { gate, receipts } = fixture();
  assert.throws(() => assertReady({ action: 'build', target: 'Peek' }, [], gate), /essentials/);
  assert.throws(() => assertReady({ action: 'ui', target: 'Peek', args: ['inspect', '-a', '999'] }, receipts, gate), /PID/);
});

test('requires managed UI-test apphost and only accepts vstest DLLs for native projects', () => {
  const { gate } = fixture();
  assert.throws(() => validateAction({ action: 'test', target: 'Peek',
    project: gate.targets[0].testProjects[0], assembly: 'x64\\Debug\\Peek.UITests.dll' }, gate), /Test exe/);
  gate.targets[0].testProjects = ['src\\modules\\peek\\Native.UITests.vcxproj'];
  assert.equal(validateAction({ action: 'test', target: 'Peek', project: gate.targets[0].testProjects[0],
    assembly: 'x64\\Debug\\Native.UITests.dll' }, gate).action, 'test');
});

test('rejects missing target, skipped tests, omitted builds and fabricated UI evidence', () => {
  const mutations = [
    f => { f.result.targets = []; },
    f => { f.receipts.find(r => r.request.action === 'test').data.skippedTests = 1; },
    f => { f.receipts = f.receipts.filter(r => !(r.request.action === 'build' && r.request.project.endsWith('UITests.csproj'))); },
    f => { f.receipts.find(r => r.request.action === 'ui' && r.request.args[0] === 'screenshot').artifacts = []; },
    f => { f.result.targets[0].items[0].receipts = ['invented', 'more-invented']; },
    f => { f.result.head = 'e'.repeat(40); },
    f => { f.result.targets[0].items[0].status = 'BLOCKED'; },
    f => { f.receipts[0].exitCode = 1; },
    f => { f.receipts = f.receipts.filter(r => r.request.action !== 'reference'); },
    f => { f.result.targets[0].items[0].expected = 'Not the observed value'; },
    f => { f.receipts.reverse(); },
    f => { f.receipts.find(r => r.request.action === 'build').data.projectTargetPath = 'C:\\Other\\stale.dll'; },
    f => { f.result.targets[0].items[0].directPaths = []; },
  ];
  for (const mutation of mutations) {
    const f = fixture();
    mutation(f);
    assert.throws(() => validateResult(f.gate, f.receipts, f.result));
  }
});

test('never silently accepts a second scoped target with no evidence', () => {
  const { gate, receipts, result } = fixture();
  gate.targets.push({ ...gate.targets[0], name: 'Second' });
  result.targets.push({ ...result.targets[0], name: 'Second' });
  assert.throws(() => validateResult(gate, receipts, result), /Unbuilt project/);
});

test('requires a finalized video and an annotated story bound to each actual claim/raw image', () => {
  for (const mutate of [
    f => { f.receipts.find(r => r.request.action === 'record_stop').data.frames = 0; },
    f => { f.receipts.find(r => r.request.action === 'record_stop').artifacts = []; },
    f => { f.result.targets[0].items[0].receipts = f.result.targets[0].items[0].receipts.slice(0, 3); },
    f => { f.receipts.find(r => r.request.action === 'annotate').data.expected = 'Unrelated state'; },
    f => { f.receipts.find(r => r.request.action === 'annotate').data.sourceSha256 = '0'.repeat(64); },
    f => { f.receipts.find(r => r.request.action === 'annotate').artifacts = []; },
    f => {
      const index = f.receipts.findIndex(r => r.request.action === 'ui' && r.request.args[0] === 'screenshot');
      const [raw] = f.receipts.splice(index, 1);
      f.receipts.splice(f.receipts.findIndex(r => r.request.action === 'record_stop') + 1, 0, raw);
    },
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => validateResult(f.gate, f.receipts, f.result));
  }
});

test('rejects unrecorded interactions, missing recording PID, and invalid annotation rectangles', () => {
  const { gate, receipts } = fixture();
  const before = receipts.slice(0, receipts.findIndex(r => r.request.action === 'record_start'));
  assert.throws(() => assertReady({ action: 'ui', target: 'Peek', args: ['invoke', 'OpenButton', '-a', '123'] }, before, gate), /recording/);
  assert.throws(() => validateAction({ action: 'record_start', target: 'Peek', appPid: 0 }, gate), /PID/);
  const annotation = receipts.find(r => r.request.action === 'annotate').request;
  assert.throws(() => validateAction({ ...annotation, highlights: [{ x: -1, y: 0, width: 20, height: 20, label: 'bad' }] }, gate), /highlight/);
  assert.throws(() => assertReady({ action: 'record_stop', target: 'Peek' }, before, gate), /No active recording/);
});

test('requires the expected-value assertion itself inside the selected recording', () => {
  const { gate, receipts, result } = fixture();
  const index = receipts.findIndex(r => r.request.action === 'ui' && r.request.args[0] === 'wait-for');
  const actual = receipts[index];
  const unrelated = structuredClone(actual);
  unrelated.id += '-unrelated';
  unrelated.request.args[unrelated.request.args.indexOf('--value') + 1] = 'Other state';
  receipts.splice(index, 1, unrelated);
  receipts.splice(receipts.findIndex(r => r.request.action === 'record_stop') + 1, 0, actual);
  result.targets[0].items[0].receipts.push(unrelated.id);
  assert.throws(() => validateResult(gate, receipts, result), /video covering/);
});

test('cannot record one ready PID and assert or screenshot a second PID of the same target', () => {
  for (const verb of ['wait-for', 'screenshot']) {
    const { gate, receipts, result } = fixture();
    const launch = structuredClone(receipts.find(r => r.request.action === 'launch'));
    launch.id += '-second';
    launch.data.appPid = 456;
    receipts.splice(receipts.findIndex(r => r.request.action === 'record_start'), 0, launch);
    const ui = receipts.find(r => r.request.action === 'ui' && r.request.args[0] === verb);
    ui.request.args[ui.request.args.indexOf('-a') + 1] = '456';
    assert.throws(() => validateResult(gate, receipts, result), /active recording PID/);
  }
});

test('findings distinguish product/test/environment/improvement and cannot invent source locations', () => {
  const { gate } = fixture();
  const result = { status: 'BLOCKED', head: gate.head, base: gate.base, pr: gate.pr, findings: [{
    category: 'environment', severity: 'error', title: 'Capture unavailable', expected: 'A live video',
    observed: 'No interactive capture device', reproduction: 'Start recording the launched target', receipts: [],
  }] };
  assert.equal(validateAction({ action: 'report', result }, gate).result.status, 'BLOCKED');
  assert.throws(() => validateAction({ action: 'report', result: { ...result, status: 'PASS' } }, gate));
  result.findings[0].path = 'src\\other\\Unrelated.xaml';
  assert.throws(() => validateAction({ action: 'report', result }, gate), /outside/);
});
