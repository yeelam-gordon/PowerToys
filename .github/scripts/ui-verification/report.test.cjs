// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const R = require('./report.cjs');

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const url = id => `https://github.com/user-attachments/assets/00000000-0000-0000-0000-${String(id).padStart(12, '0')}`;
const env = () => ({ GITHUB_REPOSITORY: 'example/private-fixture', UI_PR: '7', UI_RUN_ID: '99',
  UI_HEAD: head, UI_EVIDENCE_DIRECTORY: path.join(os.tmpdir(), 'not-a-product-capture'),
  UI_ARTIFACT_URL: 'https://github.com/example/private-fixture/actions/runs/99',
  UI_WINDOWS_RESULT: 'success', UI_ATTEST_RESULT: 'success' });
const config = () => R.parseConfig(env());

// Signature-only synthetic Buffers are UNIT FIXTURES, never genuine UI proof.
// Runtime acceptance/capture and hosted publication are intentionally not run.
function fixture() {
  const files = new Map();
  const receipts = [];
  function receipt(action, args = [], data = {}) {
    const r = { id: crypto.randomUUID(),
      request: { action, target: 'Peek', args: action === 'ui' ? [...args, '-a', '123'] : args },
      exitCode: 0, data, artifacts: [] };
    receipts.push(r);
    return r;
  }
  function artifact(r, name, bytes) {
    files.set(`${r.id}/${name}`, bytes);
    r.artifacts.push({ name, bytes: bytes.length, sha256: hash(bytes) });
  }
  const start = receipt('record_start', [], { appPid: 123 });
  const click = receipt('ui', ['invoke']);
  const assertion = receipt('ui', ['get-property']);
  assertion.output = 'Preview ready';
  const raw = receipt('ui', ['screenshot']);
  artifact(raw, 'screenshot.png', Buffer.from('89504e470d0a1a0a000102030405', 'hex'));
  const annotate = receipt('annotate');
  artifact(annotate, 'annotated.png', Buffer.from('89504e470d0a1a0a060708090a0b', 'hex'));
  const stop = receipt('record_stop', [], { startReceiptId: start.id, appPid: 123,
    frames: 10, elapsedMs: 2000, width: 800, height: 600, codec: 'h264' });
  const mp4 = Buffer.alloc(80);
  mp4.write('ftyp', 4);
  artifact(stop, 'recording.mp4', mp4);
  const story = { title: 'Preview opens', actionText: 'Invoke preview button', expected: 'Preview ready',
    observed: 'Preview ready', highlights: [{ x: 1, y: 1, width: 20, height: 20, label: 'Preview' }],
    sourceReceipt: raw.id, sourceSha256: raw.artifacts[0].sha256 };
  annotate.data = { ...story, screenshotReceipt: raw.id };
  const worker = { status: 'PASS', head, base, pr: 7, targets: [{ name: 'Peek', status: 'PASS', items: [{
    claim: story.title, expected: story.expected, observed: story.observed, directPaths: ['src/Peek.cs'],
    receipts: [assertion.id, raw.id, annotate.id, stop.id],
  }] }] };
  const collection = { files: [], errors: [], interrupted: [] };
  const f = { files, issues: [], receipts, worker, story, collection, start, click, assertion, raw, annotate, stop };
  f.seal = ({ includeWorker = true } = {}) => {
    if (includeWorker) files.set('worker-result.json', Buffer.from(JSON.stringify(worker)));
    else files.delete('worker-result.json');
    files.set('receipts.jsonl', Buffer.from(receipts.map(r => JSON.stringify(r)).join('\n')));
    files.set(`${annotate.id}/story.json`, Buffer.from(JSON.stringify(story)));
    collection.files = [...files].filter(([p]) => p !== 'collection.json').map(([p, b]) =>
      ({ path: p, bytes: b.length, sha256: hash(b) }));
    files.set('collection.json', Buffer.from(JSON.stringify(collection)));
    return f;
  };
  return f.seal();
}

function findings(f, rows, status = 'NEEDS_IMPROVEMENT', identity = {}) {
  f.files.set('agent-findings.json', Buffer.from(JSON.stringify({ head, base, pr: 7, ...identity, status, findings: rows })));
  return f.seal();
}
function finding(f, overrides = {}) {
  return { category: 'improvement', severity: 'warning', path: 'src/Peek.cs', line: 2,
    title: 'Clarify empty preview', expected: 'Clear status', observed: 'Ambiguous status',
    reproduction: 'Open the empty preview', receipts: [f.assertion.id], ...overrides };
}
function failureFixture() {
  const f = fixture();
  f.assertion.exitCode = 1;
  f.assertion.output = 'Preview stayed blank';
  f.story.title = 'Preview failed to open';
  f.story.observed = f.assertion.output;
  f.annotate.data = { ...f.story, screenshotReceipt: f.raw.id };
  findings(f, [finding(f, { category: 'product', severity: 'error', title: f.story.title,
    expected: f.story.expected, observed: f.story.observed,
    receipts: [f.assertion.id, f.raw.id, f.annotate.id, f.stop.id] })], 'FAIL');
  f.sealFailure = () => f.seal({ includeWorker: false });
  return f.sealFailure();
}
function validate(f, c = config()) { return R.validateEvidence(c, f, { base }); }
function body(f, c = config()) { return R.buildReview(c, validate(f, c)); }

class FakeAPI {
  constructor(options = {}) { this.options = options; this.calls = []; this.reviews = []; this.headReads = 0; this.posts = 0; this.updates = 0; this.reviewReads = 0; }
  async request(route, init = {}) {
    this.calls.push({ route, ...init });
    if (init.method === 'POST') {
      assert.match(route, /^repos\/example\/private-fixture\/pulls\/7\/reviews$/);
      this.posts++;
      const payload = JSON.parse(init.body);
      assert.equal(payload.event, 'COMMENT');
      assert.equal(payload.commit_id, head);
      if (this.options.failPost) throw new Error('test API 500');
      const review = { ...payload, id: 8, state: 'COMMENTED', user: { login: 'github-actions[bot]', type: 'Bot' } };
      this.reviews.push(review);
      return review;
    }
    if (init.method === 'PUT') {
      assert.match(route, /^repos\/example\/private-fixture\/pulls\/7\/reviews\/\d+$/);
      this.updates++;
      const payload = JSON.parse(init.body);
      assert.deepEqual(Object.keys(payload), ['body'], 'retry can update only its review body');
      if (this.options.failPut) throw new Error('test review PUT 500');
      const review = this.reviews.find(r => String(r.id) === route.split('/').at(-1));
      assert.ok(review);
      review.body = payload.body;
      return review;
    }
    if (route.endsWith('/pulls/7')) {
      this.headReads++;
      return { head: { sha: this.options.superseded && this.headReads >= this.options.superseded ? 'c'.repeat(40) : head },
        base: { sha: base } };
    }
    if (/\/reviews\/\d+$/.test(route)) {
      const r = structuredClone(this.reviews.find(r => String(r.id) === route.split('/').at(-1)));
      return this.options.readback ? this.options.readback(r) : r;
    }
    if (route === 'repos/example/private-fixture') return { id: 1234 };
    throw new Error(`Unexpected mock route: ${route}`);
  }
  async pages(route) {
    this.calls.push({ route, pages: true });
    if (route.endsWith('/files')) return this.options.files || [];
    if (route.endsWith('/reviews')) {
      this.reviewReads++;
      await this.options.beforeReviews?.(this, this.reviewReads);
      return this.reviews;
    }
    throw new Error('Unexpected paginated mock route');
  }
}

function storedReview(f, { id = 5, user = { login: 'github-actions[bot]', type: 'Bot' }, uploadErrors = [] } = {}) {
  return { ...R.buildReview(config(), validate(f), [], {}, uploadErrors), id, state: 'COMMENTED', user };
}

test('environment validation pins repository, run, artifact host, integer IDs and head', () => {
  assert.equal(config().pr, 7);
  assert.equal(R.parseConfig({ ...env(), UI_ARTIFACT_URL: `${env().UI_ARTIFACT_URL}/artifacts/5` }).runId, 99);
  for (const [key, values] of Object.entries({
    UI_PR: ['0', '-1', '1.2', '1e2', '9007199254740993'],
    UI_RUN_ID: ['0', 'x'], UI_HEAD: ['a'.repeat(39), 'z'.repeat(40)],
    GITHUB_REPOSITORY: ['../repo', 'repo', 'x/y/z'],
    UI_WINDOWS_RESULT: ['unknown', 'PASS'], UI_ATTEST_RESULT: ['unknown', 'PASS'],
    UI_ARTIFACT_URL: ['https://evil.test/x', 'http://github.com/example/private-fixture/actions/runs/99',
      'https://github.com/example/private-fixture/actions/runs/98', `${env().UI_ARTIFACT_URL}?redirect=evil`,
      'https://user:pass@github.com/example/private-fixture/actions/runs/99',
      'https://github.com/other/repo/actions/runs/99'],
  })) for (const value of values) assert.throws(() => R.parseConfig({ ...env(), [key]: value }), key);
});

test('complete candidate-bound receipts and per-target media chain can PASS in artifact-only mode', () => {
  const f = fixture();
  const report = validate(f);
  assert.equal(report.status, 'PASS');
  assert.equal(report.media.length, 3);
  const review = body(f);
  assert.equal(review.event, 'COMMENT');
  assert.match(review.body, /not embedded/);
  assert.match(review.body, /Preserved raw screenshot/);
  assert.match(review.body, /Invoke preview button/);
  assert.match(review.body, /AI-assisted automated COMMENT review/);
  assert.ok(review.body.includes(R.marker(config())));
  assert.ok(!review.body.includes('!['));
  assert.ok(!review.body.includes('file://'));
});

test('all stage outcomes and missing downloads report BLOCKED instead of false PASS', async () => {
  for (const windowsResult of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const attestResult of ['success', 'failure', 'cancelled', 'skipped']) {
      const c = R.parseConfig({ ...env(), UI_WINDOWS_RESULT: windowsResult, UI_ATTEST_RESULT: attestResult });
      const report = validate(fixture(), c);
      assert.equal(report.status, windowsResult === 'success' && attestResult === 'success' ? 'PASS' : 'BLOCKED');
      if (windowsResult !== 'success') assert.ok(report.diagnostics.some(d => d.includes(`Windows stage ${windowsResult}`)));
      if (attestResult !== 'success') assert.ok(report.diagnostics.some(d => d.includes(`attestation stage ${attestResult}`)));
    }
  }
  const api = new FakeAPI();
  const evidence = R.loadEvidence(path.join(os.tmpdir(), crypto.randomUUID(), 'absent'));
  const result = await R.publish({ ...config(), windowsResult: 'cancelled', attestResult: 'skipped' }, { api, evidence });
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.review.body, /Collection missing/);
  assert.match(result.review.body, /No complete feature video/);
  assert.match(result.review.body, /cancelled/);
});

test('worker identity, manifest errors, absent media and broken receipt chains never PASS', () => {
  const mutations = [
    f => { f.worker.head = 'c'.repeat(40); },
    f => { f.worker.base = 'c'.repeat(40); },
    f => { f.worker.pr = 8; },
    f => { f.worker.status = 'FAIL'; },
    f => { f.worker.targets = []; },
    f => { f.worker.targets.push({ name: 'Untested', status: 'PASS', items: [] }); },
    f => { f.worker.targets.push(f.worker.targets[0]); },
    f => { f.worker.targets[0].items[0].receipts = ['invented']; },
    f => { f.worker.targets[0].items[0].directPaths = ['../fake.cs']; },
    f => { f.collection.errors.push({ error: 'Collection failed' }); },
    f => { f.collection.interrupted.push('killed-command'); },
    f => { f.assertion.exitCode = 1; },
    f => { f.assertion.output = 'Not the expected text'; },
    f => { f.raw.request.target = 'Other'; },
    f => { f.receipts.push(f.assertion); },
    f => { f.stop.data.frames = 0; },
    f => { f.stop.data.startReceiptId = 'invented'; },
    f => { f.story.sourceSha256 = '0'.repeat(64); },
    f => { f.story.title = 'Unrelated story'; },
    f => { f.story.highlights = []; },
    f => { f.files.delete(`${f.raw.id}/screenshot.png`); },
    f => { f.files.delete(`${f.annotate.id}/annotated.png`); },
    f => { f.files.delete(`${f.stop.id}/recording.mp4`); },
    f => { f.files.set(`${f.stop.id}/recording.mp4`, Buffer.from('not an MP4')); },
    f => { f.receipts.reverse(); },
    f => { f.click.request.args = ['inspect']; },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f); f.seal();
    assert.equal(validate(f).status, 'BLOCKED', mutate.toString());
  }
  const f = fixture();
  f.files.set(`${f.raw.id}/screenshot.png`, Buffer.from('tampered after collection'));
  assert.equal(validate(f).status, 'BLOCKED');
});

test('expected-value assertion, raw screenshot and interaction must use the recorded PID inside the selected interval', () => {
  const mutations = [
    f => { f.assertion.request.args = ['get-property', '-a', '999']; },
    f => { f.raw.request.args = ['screenshot', '-a', '999']; },
    f => { f.click.request.args = ['invoke', '-a', '999']; },
    f => { f.assertion.request.args = ['get-property']; },
    f => { f.raw.request.args = ['screenshot']; },
    f => { f.assertion.request.args = ['get-property', '-a', '123', '-a', '999']; },
    f => { f.start.data.appPid = 0; f.stop.data.appPid = 0; },
    f => {
      // Only an unrelated assertion is recorded; the receipt proving the
      // claimed expected value occurs AFTER recording stopped.
      const unrelated = { ...structuredClone(f.assertion), id: crypto.randomUUID(), output: 'Unrelated property' };
      f.receipts.splice(f.receipts.indexOf(f.assertion), 1, unrelated);
      f.receipts.push(f.assertion);
      f.worker.targets[0].items[0].receipts.push(unrelated.id);
    },
    f => {
      f.receipts.splice(f.receipts.indexOf(f.raw), 1);
      f.receipts.push(f.raw);
    },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f); f.seal();
    assert.equal(validate(f).status, 'BLOCKED', mutate.toString());
  }
});

test('multiple linked assertions search for the expected value AND recording binding, not the first assertion', () => {
  for (const kind of ['unrelated', 'outside', 'wrong-pid']) {
    const f = fixture();
    const extra = { ...structuredClone(f.assertion), id: crypto.randomUUID() };
    if (kind === 'unrelated') extra.output = 'Unrelated property';
    if (kind === 'wrong-pid') extra.request.args = ['get-property', '-a', '999'];
    if (kind === 'outside') f.receipts.push(extra);
    else f.receipts.splice(f.receipts.indexOf(f.assertion), 0, extra);
    f.worker.targets[0].items[0].receipts.unshift(extra.id);
    f.seal();
    assert.equal(validate(f).status, 'PASS', kind);
  }
  const f = fixture();
  f.assertion.request.args = ['wait-for', '-a', '123', '--value', f.story.expected];
  delete f.assertion.output;
  f.seal();
  assert.equal(validate(f).status, 'PASS');
});

test('nonzero test-command receipt is a run blocker, not an inferred product defect', () => {
  const f = fixture();
  f.receipts.push({ id: crypto.randomUUID(), request: { action: 'test', target: 'Peek' },
    exitCode: 2, output: 'Unknown switch --malformed-command' });
  f.files.set('worker-failure.json', Buffer.from(JSON.stringify({ stage: 'test', message: 'Malformed test invocation' })));
  f.files.set('operation-errors.jsonl', Buffer.from(JSON.stringify({ action: 'test', error: 'Command argument rejected' })));
  f.seal();
  assert.equal(validate(f).status, 'BLOCKED');
  const review = body(f);
  assert.match(review.body, /Malformed test invocation/);
  assert.match(review.body, /Command argument rejected/);
  assert.match(review.body, /not by itself a product defect/);
  assert.doesNotMatch(review.body, /Agent-reported product findings/);
});

test('category-separated, nonempty findings remain visible; only explicit receipt-bound failures yield FAIL', () => {
  const f = fixture();
  findings(f, [finding(f)]);
  assert.equal(validate(f).status, 'NEEDS_IMPROVEMENT');
  assert.match(body(f).body, /Agent-reported improvement findings/);
  findings(f, [finding(f, { category: 'product', severity: 'error' })], 'FAIL');
  assert.equal(validate(f).status, 'FAIL');
  assert.match(body(f).body, /not an independent confirmation/);
  findings(f, [finding(f, { category: 'environment', severity: 'error' })], 'BLOCKED');
  assert.equal(validate(f).status, 'BLOCKED');
  assert.match(body(f).body, /environment blocker/);
  findings(f, [finding(f, { receipts: [] })]);
  assert.equal(validate(f).status, 'NEEDS_IMPROVEMENT');
  assert.match(body(f).body, /unverified agent finding/);
  findings(f, [finding(f, { category: 'product', severity: 'error', receipts: ['invented'] })], 'FAIL');
  assert.equal(validate(f).status, 'BLOCKED');
  assert.match(body(f).body, /Clarify empty preview/);
  for (const identity of [{ head: 'c'.repeat(40) }, { base: 'c'.repeat(40) }, { pr: 8 }]) {
    findings(f, [finding(f)], 'NEEDS_IMPROVEMENT', identity);
    assert.equal(validate(f).status, 'BLOCKED');
    assert.equal(validate(f).findings.length, 0);
  }
  findings(f, [], 'FAIL');
  assert.equal(validate(f).status, 'BLOCKED');
});

test('inline comments require exact changed path and an actual right-side diff line', () => {
  const patch = '@@ -1,3 +1,3 @@\n context\n-old\n+new\n tail\n@@ -9 +9,0 @@\n-deleted';
  assert.deepEqual([...R.rightSideLines(patch)], [1, 2, 3]);
  assert.deepEqual([...R.rightSideLines('@@ -1 +1,0 @@\n-only removed')], []);
  const f = fixture();
  findings(f, [finding(f), finding(f, { path: 'src/Unchanged.cs' }), finding(f, { line: 90 }),
    finding(f, { path: 'src/Removed.cs' })]);
  const review = R.buildReview(config(), validate(f), [
    { filename: 'src/Peek.cs', status: 'modified', patch },
    { filename: 'src/Removed.cs', status: 'removed', patch },
  ]);
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].path, 'src/Peek.cs');
  assert.equal(review.comments[0].line, 2);
  assert.equal(review.comments[0].side, 'RIGHT');
  assert.match(review.body, /no verified diff anchor/);
  assert.equal(R.buildReview(config(), validate(f), [{ filename: 'src/Peek.cs', status: 'modified' }]).comments.length, 0);
});

test('untrusted story/findings are bounded and cannot inject Markdown, mentions, links or local paths', () => {
  const hostile = '@maintainers ![x](https://evil.test/a) <img src=x> `x`\n# heading C:\\private\\secret.png /home/runner/secret';
  const f = fixture();
  f.story.title = hostile;
  f.worker.targets[0].items[0].claim = hostile;
  findings(f, [finding(f, { title: hostile, reproduction: hostile, observed: hostile })]);
  f.seal();
  const review = body(f);
  assert.doesNotMatch(review.body, /@maintainers|!\[x\]|<img|https:\/\/evil|C:\\private|\/home\/runner/);
  assert.match(review.body, /＠maintainers/);
  assert.ok(review.body.length < R.LIMITS.body);
  assert.ok(R.text('a'.repeat(1_000_000)).length <= 420);
  assert.equal(R.sourcePath('https://evil/path'), null);
  assert.equal(R.sourcePath('C:\\local\\file'), null);
});

function materialize(t, f) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-report-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [p, bytes] of f.files) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), bytes);
  }
  return dir;
}

// Exercise the real staging code, not a second hand-built manifest. The source
// directory contains ONLY synthetic test data; collector code comes from this
// trusted checkout. Nothing staged here is executed or presented as a UI capture.
async function collectFixture(t, f, prepare = () => {}) {
  const { collectEvidence } = await import('./windows/collect-evidence.mjs');
  const source = materialize(t, f);
  fs.unlinkSync(path.join(source, 'collection.json'));
  for (const r of f.receipts) {
    const operation = path.join(source, r.id);
    fs.mkdirSync(operation, { recursive: true });
    for (const [name, contents] of Object.entries({
      'request.json': JSON.stringify(r.request),
      'command.json': JSON.stringify({ state: 'completed', exitCode: r.exitCode }),
      'stdout.log': r.output || '', 'stderr.log': '',
    })) fs.writeFileSync(path.join(operation, name), contents);
  }
  fs.writeFileSync(path.join(source, f.start.id, 'capture-window.json'),
    JSON.stringify({ pid: 123, left: 0, top: 0, width: 800, height: 600 }));
  await prepare(source);
  const staged = `${source}-staged`;
  t.after(() => fs.rmSync(staged, { recursive: true, force: true }));
  const manifest = collectEvidence(source, staged);
  return { manifest, evidence: R.loadEvidence(staged) };
}

test('real collector complete media output accepts capture-window, >25MB video and 25MB diagnostic log', async t => {
  const f = fixture();
  const video = Buffer.alloc(25_000_001);
  video.write('ftyp', 4);
  f.files.set(`${f.stop.id}/recording.mp4`, video);
  f.stop.artifacts[0] = { name: 'recording.mp4', bytes: video.length, sha256: hash(video) };
  f.files.set('vs-setup.stdout.log', Buffer.alloc(25_000_000, 32));
  f.seal();
  const { manifest, evidence } = await collectFixture(t, f);
  assert.deepEqual(manifest.errors, []);
  assert.deepEqual(manifest.interrupted, []);
  assert.deepEqual(evidence.issues, []);
  assert.ok(manifest.files.some(row => row.path === `${f.start.id}/capture-window.json`));
  assert.equal(evidence.files.get('vs-setup.stdout.log').length, 25_000_000);
  const report = validate(evidence);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.status, 'PASS');
  assert.equal(report.media.find(m => m.kind === 'video').bytes.length, 25_000_001);
  assert.equal(report.media.length, 3);
  assert.equal(R.fileLimit(`${f.stop.id}/recording.mp4`), 128_000_000);
  assert.equal(R.fileLimit(`${f.start.id}/capture-window.json`), 25_000_000);
});

test('real collector recovered tool-input rejection remains a nonblocking PASS note', async t => {
  const f = fixture();
  f.files.set('operation-errors.jsonl', Buffer.from(JSON.stringify({
    at: '2026-12-24T00:00:00Z', action: 'ui', error: 'Invalid --timeout argument; corrected request accepted',
  }) + '\n'));
  f.seal();
  const { manifest, evidence } = await collectFixture(t, f);
  assert.deepEqual(manifest.errors, []);
  const report = validate(evidence);
  assert.equal(report.status, 'PASS');
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.notes.length, 1);
  const api = new FakeAPI();
  const result = await R.publish(config(), { api, evidence });
  assert.equal(result.status, 'PASS');
  assert.match(result.review.body, /Corrected-tool-input \/ pre-execution notes \(nonblocking\)/);
  assert.match(result.review.body, /Rejected tool inputs were recovered/);
  assert.match(result.review.body, /corrected request accepted/);
  assert.doesNotMatch(result.review.body, /Agent-reported product findings/);
});

test('real collector failed UI/findings media is diagnostic despite absent worker PASS, and stays FAIL on reporter retry', async t => {
  const f = failureFixture();
  const { manifest, evidence } = await collectFixture(t, f);
  assert.deepEqual(manifest.errors, []);
  assert.ok(!evidence.files.has('worker-result.json'));
  const report = validate(evidence);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.media.length, 3);
  assert.ok(report.media.every(m => m.diagnostic));
  assert.ok(report.diagnostics.some(d => d.includes('exited 1')));
  const api = new FakeAPI();
  let uploads = 0;
  let result;
  assert.equal(await R.cli(env(), { run: async () => {
    result = await R.publish(config(), { api, evidence, mediaToken: 'ghp_user',
      upload: async () => url(++uploads) }); return result;
  }, log: () => assert.fail('failure captures must not turn a genuine failure green'), error: () => {} }), 1);
  assert.match(result.review.body, /Diagnostic failed-test recording \(not PASS proof\)/);
  assert.match(result.review.body, /Diagnostic annotated screenshot \(not PASS proof\)/);
  assert.match(result.review.body, /Unannotated diagnostic screenshot/);
  assert.doesNotMatch(result.review.body, /\*\*Actual feature recording\*\*|\*\*Annotated story screenshot\*\*/);
  assert.ok(result.review.body.includes(`\n${url(1)}\n`));
  assert.equal(uploads, 2);
  assert.equal(await R.cli(env(), { run: () => R.publish(config(), { api, evidence,
    mediaToken: 'ghp_user', state: { attachments: {} },
    upload: () => assert.fail('diagnostic journal must resume without reuploading') }),
  log: () => assert.fail('current product finding must stay nonzero'), error: () => {} }), 1);
  assert.equal(api.posts, 1);
  assert.equal(uploads, 2);
});

test('failure diagnostic clips exclude unbound PID/target/interval/hash data without suppressing actual failures', () => {
  const mutations = [
    f => { f.stop.data.appPid = 999; },
    f => { f.stop.data.startReceiptId = 'invented'; },
    f => { f.raw.request.args = ['screenshot', '-a', '999']; },
    f => { f.assertion.request.args = ['get-property', '-a', '999']; },
    f => { f.raw.request.target = 'Other'; },
    f => { f.receipts.splice(f.receipts.indexOf(f.assertion), 1); f.receipts.push(f.assertion); },
    f => { f.stop.data.frames = 0; },
  ];
  for (const mutate of mutations) {
    const f = failureFixture();
    mutate(f); f.sealFailure();
    const report = validate(f);
    assert.equal(report.status, 'FAIL');
    assert.equal(report.media.length, 0, mutate.toString());
    assert.ok(report.diagnostics.some(d => d.includes('exited 1')));
  }
  const tampered = failureFixture();
  tampered.files.set(`${tampered.stop.id}/recording.mp4`, Buffer.from('tampered after collection'));
  assert.equal(validate(tampered).media.length, 0);
  const badStory = failureFixture();
  badStory.story.sourceSha256 = '0'.repeat(64);
  badStory.sealFailure();
  const report = validate(badStory);
  assert.equal(report.status, 'FAIL');
  assert.deepEqual(report.media.map(m => m.kind).sort(), ['original', 'video']);
});

test('a same-PID finding-linked raw-only diagnostic is labelled unannotated, never fabricated as a story/video', () => {
  const f = failureFixture();
  findings(f, [finding(f, { category: 'test', severity: 'error', receipts: [f.assertion.id, f.raw.id] })], 'FAIL');
  f.sealFailure();
  const report = validate(f);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.media.length, 1);
  assert.equal(report.media[0].kind, 'original');
  assert.equal(report.media[0].diagnostic, true);
  const review = R.buildReview(config(), report);
  assert.match(review.body, /Unannotated diagnostic screenshot \(not story\/PASS proof\)/);
  assert.doesNotMatch(review.body, /Diagnostic failed-test recording|\*\*Annotated story screenshot\*\*/);
  f.start.data.appPid = 999;
  f.sealFailure();
  assert.equal(validate(f).media.length, 0);
});

test('real collector input notes cannot mask an executed nonzero receipt or unsuccessful stage', async t => {
  const f = fixture();
  f.files.set('operation-errors.jsonl', Buffer.from(JSON.stringify({ action: 'test', error: 'Invalid argument' })));
  f.receipts.push({ id: crypto.randomUUID(), request: { action: 'test', target: 'Peek' }, exitCode: 2 });
  f.seal();
  const { manifest, evidence } = await collectFixture(t, f);
  assert.deepEqual(manifest.errors, []);
  const report = validate(evidence);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(report.notes.length, 1);
  assert.ok(report.diagnostics.some(d => d.includes('exited 2')));
  assert.equal(report.findings.length, 0);
  for (const field of ['windowsResult', 'attestResult']) {
    assert.equal(validate(evidence, { ...config(), [field]: 'cancelled' }).status, 'BLOCKED');
  }
  assert.match(R.buildReview(config(), report).body, /Recovery is not asserted/);
});

test('real collector 160-operation envelope above 512 files passes reporter staging validation', async t => {
  const f = fixture();
  const { manifest, evidence } = await collectFixture(t, f, source => {
    for (let i = 0; i < 160; i++) {
      const operation = path.join(source, crypto.randomUUID());
      fs.mkdirSync(operation);
      for (const [name, contents] of Object.entries({
        'request.json': '{"action":"build"}', 'command.json': '{"state":"completed","exitCode":0}',
        'stdout.log': 'build fixture', 'stderr.log': '', 'transport.json': '{}',
        'capture-window.json': '{}', 'tests.trx': '<TestRun/>',
        'build-errors.0.log': '', 'build-errors.1.log': '', 'build-errors.2.log': '',
      })) fs.writeFileSync(path.join(operation, name), contents);
    }
  });
  assert.deepEqual(manifest.errors, []);
  assert.ok(manifest.files.length > 512);
  assert.ok(manifest.files.length < 4096);
  assert.deepEqual(evidence.issues, []);
  assert.equal(validate(evidence).status, 'PASS');
});

test('real collector files can be read/hashed above JSON parse cap, which is enforced explicitly', async t => {
  const f = fixture();
  f.files.set('agent-findings.json', Buffer.from('{}' + ' '.repeat(R.LIMITS.text)));
  f.seal();
  const { manifest, evidence } = await collectFixture(t, f);
  assert.deepEqual(manifest.errors, []);
  assert.deepEqual(evidence.issues, []);
  assert.ok(evidence.files.get('agent-findings.json').length > R.LIMITS.text);
  const report = validate(evidence);
  assert.equal(report.status, 'BLOCKED');
  assert.ok(report.diagnostics.some(d => d.includes('JSON/JSONL parsing limit (2000000 bytes) exceeded for agent-findings.json')));
});

test('real collector and reporter retain 128MB video / 25MB other-file upper bounds', async t => {
  const f = fixture();
  const { manifest, evidence } = await collectFixture(t, f, source => {
    // Sparse oversized files exercise producer rejection without reading or
    // allocating their advertised sizes.
    fs.truncateSync(path.join(source, f.stop.id, 'recording.mp4'), 128_000_001);
    const log = path.join(source, 'vs-setup.stdout.log');
    fs.writeFileSync(log, '');
    fs.truncateSync(log, 25_000_001);
  });
  assert.ok(manifest.errors.some(e => e.path.replaceAll('\\', '/') === `${f.stop.id}/recording.mp4`));
  assert.ok(manifest.errors.some(e => e.path === 'vs-setup.stdout.log'));
  assert.equal(validate(evidence).status, 'BLOCKED');
  assert.equal(R.LIMITS.total, 256_000_000);
  assert.equal(R.LIMITS.files, 4096);
});

test('manifest count boundary accepts 4096 entries and rejects 4097', () => {
  const f = fixture();
  while (f.files.size - 1 < 4096) f.files.set(`${crypto.randomUUID()}/stdout.log`, Buffer.alloc(0));
  f.seal();
  assert.equal(f.collection.files.length, 4096);
  assert.equal(validate(f).status, 'PASS');
  f.files.set(`${crypto.randomUUID()}/stdout.log`, Buffer.alloc(0));
  f.seal();
  assert.equal(f.collection.files.length, 4097);
  assert.equal(validate(f).status, 'BLOCKED');
});

test('reader verifies hashes, confines names, bounds files and refuses symlinks/hardlinks', t => {
  const f = fixture();
  const dir = materialize(t, f);
  assert.equal(validate(R.loadEvidence(dir)).status, 'PASS');
  fs.appendFileSync(path.join(dir, f.raw.id, 'screenshot.png'), 'changed');
  assert.equal(validate(R.loadEvidence(dir)).status, 'BLOCKED');
  const raw = path.join(dir, f.raw.id, 'screenshot.png');
  fs.unlinkSync(raw);
  fs.linkSync(path.join(dir, f.annotate.id, 'annotated.png'), raw);
  assert.equal(validate(R.loadEvidence(dir)).status, 'BLOCKED');
  fs.unlinkSync(raw);
  // Junctions need no Windows symlink privilege; symlink files are tested on Linux.
  const originalDir = path.join(dir, f.raw.id);
  fs.rmdirSync(originalDir);
  fs.symlinkSync(path.join(dir, f.annotate.id), originalDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(validate(R.loadEvidence(dir)).status, 'BLOCKED');
  const manifest = JSON.parse(f.files.get('collection.json'));
  manifest.files.push({ path: '../escape.png', bytes: 1, sha256: '0'.repeat(64) });
  fs.writeFileSync(path.join(dir, 'collection.json'), JSON.stringify(manifest));
  assert.ok(R.loadEvidence(dir).issues.length);
  manifest.files = [{ path: 'worker-result.json', bytes: R.LIMITS.file + 1, sha256: '0'.repeat(64) }];
  fs.writeFileSync(path.join(dir, 'collection.json'), JSON.stringify(manifest));
  assert.ok(R.loadEvidence(dir).issues.length);
});

test('reader preserves original worker setup failure when collection itself is absent', async t => {
  const f = fixture();
  f.files.clear();
  f.files.set('worker-failure.json', Buffer.from(JSON.stringify({ stage: 'setup', message: 'Desktop unavailable' })));
  const dir = materialize(t, f);
  const evidence = R.loadEvidence(dir);
  const review = R.buildReview(config(), validate(evidence));
  assert.match(review.body, /Desktop unavailable/);
  assert.match(review.body, /BLOCKED/);
});

test('report-only publication pins head, reads back exact body, and deduplicates same run/head', async () => {
  const api = new FakeAPI();
  const f = fixture();
  const first = await R.publish(config(), { api, evidence: f });
  assert.equal(first.status, 'PASS');
  assert.equal(api.posts, 1);
  const duplicate = await R.publish(config(), { api, evidence: f,
    upload: () => { throw new Error('Must not upload in artifact-only mode'); } });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, 'PASS');
  assert.equal(duplicate.evidenceMatches, true);
  assert.equal(duplicate.updated, false);
  assert.equal(api.posts, 1);
  assert.ok(api.calls.every(c => !c.method || c.method === 'POST'));
  assert.ok(!api.calls.some(c => /issues\/|\/pulls\/7$/.test(c.route) && c.method));
});

test('concurrent library invocations for the same run/head create only one review', async () => {
  const api = new FakeAPI();
  const f = fixture();
  const results = await Promise.all([
    R.publish(config(), { api, evidence: f }),
    R.publish(config(), { api, evidence: f }),
  ]);
  assert.equal(api.posts, 1);
  assert.equal(results.filter(r => r.duplicate).length, 1);
  assert.ok(results.every(r => r.status === 'PASS'));
});

test('CLI exits nonzero for fresh AND duplicate FAIL/BLOCKED, but warnings may remain zero', async () => {
  for (const status of ['PASS', 'FAIL', 'BLOCKED', 'NEEDS_IMPROVEMENT']) {
    const f = fixture();
    if (status === 'FAIL') findings(f, [finding(f, { category: 'product', severity: 'error' })], 'FAIL');
    if (status === 'BLOCKED') f.files.delete(`${f.stop.id}/recording.mp4`);
    if (status === 'NEEDS_IMPROVEMENT') findings(f, [finding(f)]);
    const api = new FakeAPI();
    for (const duplicate of [false, true]) {
      const logs = [];
      const errors = [];
      let result;
      const exit = await R.cli(env(), { run: async () => {
        result = await R.publish(config(), { api, evidence: f });
        return result;
      }, log: message => logs.push(message), error: message => errors.push(message) });
      assert.equal(result.status, status);
      assert.equal(result.duplicate, duplicate);
      const failed = status === 'FAIL' || status === 'BLOCKED';
      assert.equal(exit, failed ? 1 : 0, `${status}/${duplicate}`);
      assert.equal(errors.length, failed ? 1 : 0);
      assert.equal(logs.length, failed ? 0 : 1);
      if (status === 'NEEDS_IMPROVEMENT') assert.match(logs[0], /Warning/);
    }
    assert.equal(api.posts, 1);
  }
  const errors = [];
  assert.equal(await R.cli(env(), { run: async () => ({ duplicate: true }),
    error: message => errors.push(message) }), 1);
  assert.match(errors[0], /no valid verdict/);
});

test('spoofed markers from PR authors, unrelated bots, missing authors or user-shaped Actions identities cannot suppress publication', async () => {
  for (const user of [{ login: 'pr-author', type: 'User' }, { login: 'unrelated[bot]', type: 'Bot' },
    { login: 'github-actions[bot]', type: 'User' }, null]) {
    const f = fixture();
    const api = new FakeAPI();
    api.reviews.push(storedReview(f, { id: 5, user }));
    const result = await R.publish(config(), { api, evidence: f });
    assert.equal(result.duplicate, false);
    assert.equal(result.status, 'PASS');
    assert.equal(api.posts, 1);
    assert.ok(!api.calls.some(call => call.route.endsWith('/reviews/5')));
  }
});

test('a raced author-spoofed marker is ignored; a raced trusted download failure can recover via the same review', async () => {
  for (const trusted of [false, true]) {
    const f = fixture();
    const prior = storedReview({ files: new Map(), issues: ['Download unavailable'] },
      { user: trusted ? { login: 'github-actions[bot]', type: 'Bot' } : { login: 'pr-author', type: 'User' } });
    const api = new FakeAPI({ beforeReviews: (instance, page) => {
      if (page === 2) instance.reviews.push(prior);
    } });
    let result;
    const exit = await R.cli(env(), { run: async () => {
      result = await R.publish(config(), { api, evidence: f });
      return result;
    }, log: () => {}, error: () => {} });
    assert.equal(result.duplicate, trusted);
    assert.equal(result.status, 'PASS');
    assert.equal(exit, 0);
    assert.equal(api.posts, trusted ? 0 : 1);
    assert.equal(api.updates, trusted ? 1 : 0);
  }
});

test('trusted prior PASS is checked against actual current evidence and the evidence identity, not merely its own readback', async () => {
  const f = fixture();
  const api = new FakeAPI();
  api.reviews.push(storedReview(f));
  // Same apparent manifest/proof, but current bytes are missing: validation
  // must still run and must independently reject current evidence.
  f.files.delete(`${f.stop.id}/recording.mp4`);
  const missing = await R.publish(config(), { api, evidence: f });
  assert.equal(missing.priorStatus, 'PASS');
  assert.equal(missing.currentStatus, 'BLOCKED');
  assert.equal(missing.evidenceMatches, true);
  assert.equal(missing.status, 'BLOCKED');
  assert.equal(missing.updated, true);
  assert.match(missing.review.body, /UI verification — BLOCKED/);
  // A healthy retry is revalidated and updates the same review. A historical
  // incomplete download is not a permanent failure latch.
  const changed = await R.publish(config(), { api, evidence: fixture() });
  assert.equal(changed.currentStatus, 'PASS');
  assert.equal(changed.evidenceMatches, false);
  assert.equal(changed.status, 'PASS');
  assert.equal(changed.updated, true);
  assert.equal(api.posts, 0);
  assert.equal(api.updates, 2);
});

test('old evidence markers are refreshed only after current validation; malformed verdict and wrong author fail closed', async () => {
  const f = fixture();
  const old = storedReview(f);
  old.body = old.body.replace(/<!-- ui-verification:evidence=[a-f0-9]{64} -->/, '');
  const api = new FakeAPI();
  api.reviews.push(old);
  const result = await R.publish(config(), { api, evidence: f });
  assert.equal(result.status, 'PASS');
  assert.equal(result.evidenceMatches, false);
  assert.equal(result.updated, true);
  assert.equal(api.posts, 0);
  const malformed = new FakeAPI();
  const invalid = storedReview(f);
  invalid.body = invalid.body.replace('## UI verification — PASS', '## UI verification — UNKNOWN');
  malformed.reviews.push(invalid);
  await assert.rejects(R.publish(config(), { api: malformed, evidence: f }), /unknown verdict/);
  const changedAuthor = new FakeAPI({ readback: r => ({ ...r, user: { login: 'pr-author', type: 'User' } }) });
  changedAuthor.reviews.push(storedReview(f));
  await assert.rejects(R.publish(config(), { api: changedAuthor, evidence: f }), /readback/);
  assert.equal(malformed.posts + changedAuthor.posts, 0);
});

test('a historical download failure updates to a genuine current FAIL and stays nonzero', async () => {
  const f = fixture();
  findings(f, [finding(f, { category: 'product', severity: 'error' })], 'FAIL');
  const api = new FakeAPI();
  api.reviews.push(storedReview({ files: new Map(), issues: ['Download unavailable'] }));
  let result;
  const exit = await R.cli(env(), { run: async () => {
    result = await R.publish(config(), { api, evidence: f }); return result;
  }, log: () => assert.fail('product failure must not log success'), error: () => {} });
  assert.equal(result.priorStatus, 'BLOCKED');
  assert.equal(result.status, 'FAIL');
  assert.equal(exit, 1);
  assert.equal(api.posts, 0);
  assert.equal(api.updates, 1);
});

test('superseded head blocks before publication, including head changes during upload', async () => {
  for (const superseded of [1, 2]) {
    const api = new FakeAPI({ superseded });
    await assert.rejects(R.publish(config(), { api, evidence: fixture(),
      mediaToken: 'ghp_example', upload: async () => url(1) }), /Superseded/);
    assert.equal(api.posts, 0);
  }
});

test('inline attachments use separate credential; image Markdown + bare video; raw stays downloadable', async () => {
  const api = new FakeAPI();
  const state = { attachments: {} };
  const calls = [];
  let saves = 0;
  const result = await R.publish(config(), { api, evidence: fixture(), state, mediaToken: 'gho_user',
    upload: async input => { calls.push(input); return url(calls.length); },
    saveState: async () => { saves++; } });
  assert.equal(calls.length, 2);
  assert.equal(saves, 2);
  assert.ok(calls.every(c => c.token === 'gho_user' && c.repositoryId === 1234));
  assert.match(result.review.body, /!\[Annotated feature evidence\]\(https:\/\/github.com\/user-attachments/);
  assert.ok(result.review.body.includes(`\n${url(2)}\n`));
  assert.ok(!result.review.body.includes(`](${url(2)})`));
  assert.match(result.review.body, /raw original preserved/);
});

test('partial uploads are checkpointed, failure is reported then thrown, and batch is not auto-retried', async () => {
  const api = new FakeAPI();
  const state = { attachments: {} };
  let calls = 0;
  let saved;
  await assert.rejects(R.publish(config(), { api, evidence: fixture(), state, mediaToken: 'ghp_user',
    upload: async () => { calls++; if (calls === 2) throw new Error('test upload failure'); return url(1); },
    saveState: async value => { saved = structuredClone(value); } }), /test upload failure/);
  assert.equal(calls, 2);
  assert.equal(Object.keys(saved.attachments).length, 1);
  assert.equal(api.posts, 1);
  assert.match(api.reviews[0].body, /Media upload failed/);
  assert.match(api.reviews[0].body, /test upload failure/);
  assert.match(api.reviews[0].body, /BLOCKED/);
  assert.ok(api.reviews[0].body.includes(url(1)));
});

test('partial-upload failure resumes only missing media from the trusted review journal and PUT-updates the same review', async () => {
  const f = fixture();
  const api = new FakeAPI();
  let uploads = 0;
  await assert.rejects(R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    upload: async () => { if (++uploads === 2) throw new Error('partial upload failure'); return url(1); } }),
  /partial upload failure/);
  assert.equal(api.posts, 1);
  // Removing the credential cannot silently downgrade the earlier inline request
  // to an artifact-only PASS. The successful picture mapping is still preserved.
  assert.equal(await R.cli(env(), { run: () => R.publish(config(), { api, evidence: f,
    state: { attachments: {} }, upload: () => assert.fail('missing credential must not upload') }),
  log: () => assert.fail('incomplete media must not log success'), error: () => {} }), 1);
  assert.equal(api.updates, 1);
  assert.equal(Object.keys(R.readMediaJournal(api.reviews[0], config(), validate(f)).attachments).length, 1);
  const resumed = [];
  let result;
  const exit = await R.cli(env(), { run: async () => {
    result = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user', state: { attachments: {} },
      upload: async ({ media }) => { resumed.push(media); return url(++uploads); } });
    return result;
  }, error: () => assert.fail('healthy reporter retry should recover'), log: () => {} });
  assert.equal(exit, 0);
  assert.equal(result.duplicate, true);
  assert.equal(result.updated, true);
  assert.equal(result.status, 'PASS');
  assert.equal(result.priorStatus, 'BLOCKED');
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].kind, 'video');
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 2);
  assert.equal(result.review.id, 8);
  assert.ok(result.review.body.includes(url(1)));
  assert.ok(result.review.body.includes(`\n${url(3)}\n`));
  assert.equal(Object.keys(R.readMediaJournal(result.review, config(), validate(f)).attachments).length, 2);
  const again = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload: () => assert.fail('journaled bytes must not be reuploaded') });
  assert.equal(again.status, 'PASS');
  assert.equal(again.updated, false);
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 2);
  assert.match(result.review.body, /without rerunning UI tests/);
});

test('transient missing evidence download recovers on the same review/run without uploading or rerunning UI', async () => {
  const api = new FakeAPI();
  const missing = R.loadEvidence(path.join(os.tmpdir(), crypto.randomUUID(), 'missing-download'));
  const first = await R.publish(config(), { api, evidence: missing });
  assert.equal(first.status, 'BLOCKED');
  const result = await R.publish(config(), { api, evidence: fixture(),
    upload: () => assert.fail('artifact-only recovery must not upload') });
  assert.equal(result.status, 'PASS');
  assert.equal(result.priorStatus, 'BLOCKED');
  assert.equal(result.review.id, first.review.id);
  assert.equal(result.updated, true);
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 1);
  assert.doesNotMatch(result.review.body, /Collection missing/);
});

test('PUB-001: successful uploads survive a fresh-runner missing-download retry and are reused only after evidence revalidates', async () => {
  const f = fixture();
  const api = new FakeAPI();
  const uploads = [];
  const upload = async ({ media }) => { uploads.push(media.path); return url(uploads.length); };
  const first = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload });
  assert.equal(first.status, 'PASS');
  assert.equal(uploads.length, 2);

  const missing = { files: new Map(), issues: ['Transient evidence download failed'] };
  let blocked;
  assert.equal(await R.cli(env(), { run: async () => {
    blocked = await R.publish(config(), { api, evidence: missing, state: { attachments: {} }, upload });
    return blocked;
  }, log: () => assert.fail('cached uploads must not make missing evidence pass'), error: () => {} }), 1);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.review.id, first.review.id);
  const checkpoint = R.readMediaJournal(blocked.review, config(), validate(missing));
  assert.deepEqual(checkpoint.attachments, {});
  assert.equal(Object.keys(checkpoint.retainedAttachments).length, 2);
  assert.doesNotMatch(blocked.review.body, /!\[/);
  assert.ok(!blocked.review.body.includes(url(1)) && !blocked.review.body.includes(url(2)),
    'retained-only assets must stay hidden, not appear as current evidence');
  assert.equal(uploads.length, 2);

  const recovered = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload });
  assert.equal(recovered.status, 'PASS');
  assert.equal(recovered.review.id, first.review.id);
  assert.equal(uploads.length, 2, 'successful assets must not be uploaded again');
  assert.ok(recovered.review.body.includes(url(1)) && recovered.review.body.includes(`\n${url(2)}\n`));
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 2);

  // Retention does not authorize stale hashes: even at the same path, different
  // freshly verified bytes must not reuse the earlier video checkpoint.
  const bytes = Buffer.from(f.files.get(`${f.stop.id}/recording.mp4`));
  bytes[bytes.length - 1] ^= 1;
  f.files.set(`${f.stop.id}/recording.mp4`, bytes);
  f.stop.artifacts[0].sha256 = hash(bytes);
  f.seal();
  const changed = validate(f);
  assert.equal(changed.status, 'PASS');
  const revalidated = R.readMediaJournal(recovered.review, config(), changed);
  assert.deepEqual(Object.values(revalidated.attachments), [url(1)]);
  assert.equal(Object.keys(revalidated.retainedAttachments).length, 2);
});

test('PUB002: full 40-entry journal reconciles one changed video before upload/restore and updates the same review', async () => {
  const f = fixture();
  for (let index = 1; index < R.LIMITS.targets; index++) {
    const group = fixture();
    const name = `Target ${index}`;
    group.worker.targets[0].name = name;
    for (const receipt of group.receipts) receipt.request.target = name;
    for (const [relative, bytes] of group.files) if (relative.includes('/')) f.files.set(relative, bytes);
    f.receipts.push(...group.receipts);
    f.worker.targets.push(group.worker.targets[0]);
  }
  // Keep a final manifest-listed diagnostic whose missing download establishes
  // incompleteness without hiding the already verified per-target media.
  f.files.set('vs-setup.stdout.log', Buffer.from('synthetic setup diagnostics'));
  f.seal();
  assert.equal(validate(f).status, 'PASS');
  assert.equal(validate(f).media.length, 60);
  const api = new FakeAPI();
  const uploads = [];
  const upload = async ({ media }) => { uploads.push(media.path); return url(uploads.length); };
  const first = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload });
  assert.equal(first.status, 'PASS');
  assert.equal(uploads.length, 40);
  assert.equal(Object.keys(R.readMediaJournal(first.review, config(), validate(f)).retainedAttachments).length, 40);

  const videoPath = `${f.stop.id}/recording.mp4`;
  const obsolete = `${videoPath}:${f.stop.artifacts[0].sha256}`;
  const bytes = Buffer.from(f.files.get(videoPath));
  bytes[bytes.length - 1] ^= 1;
  f.files.set(videoPath, bytes);
  f.stop.artifacts[0].sha256 = hash(bytes);
  f.seal();
  const complete = validate(f);
  assert.equal(complete.status, 'PASS');
  assert.deepEqual(complete.diagnostics, []);
  const incomplete = { files: new Map(f.files), issues: [] };
  incomplete.files.delete('vs-setup.stdout.log');
  assert.equal(validate(incomplete).status, 'BLOCKED');
  assert.equal(validate(incomplete).media.length, 60);
  await assert.rejects(R.publish(config(), { api, evidence: incomplete, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload }), /checkpoint capacity/);
  assert.equal(uploads.length, 40, 'incomplete evidence cannot evict or upload beyond the retained capacity');
  const retained = R.readMediaJournal(api.reviews[0], config(), validate(incomplete)).retainedAttachments;
  assert.equal(Object.keys(retained).length, 40);
  assert.ok(retained[obsolete], 'incomplete downloads must preserve the old checkpoint');

  const replaced = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload });
  assert.equal(replaced.status, 'PASS');
  assert.equal(replaced.updated, true);
  assert.equal(replaced.review.id, first.review.id);
  assert.deepEqual(uploads.slice(40), [videoPath], 'only the replacement video should upload');
  const journal = R.readMediaJournal(replaced.review, config(), complete);
  assert.equal(Object.keys(journal.retainedAttachments).length, 40);
  assert.equal(Object.keys(journal.attachments).length, 40);
  assert.equal(journal.retainedAttachments[obsolete], undefined);
  assert.equal(journal.attachments[`${videoPath}:${hash(bytes)}`], url(41));
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 2);
  const again = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user',
    state: { attachments: {} }, upload: () => assert.fail('replacement must not upload again') });
  assert.equal(again.status, 'PASS');
  assert.equal(again.updated, false);
  assert.equal(api.posts, 1);
  assert.equal(api.updates, 2);
  assert.equal(uploads.length, 41);
});

test('untrusted review journals are ignored; trusted journals restore only current verified path/hash GitHub asset mappings', async () => {
  const f = fixture();
  const report = validate(f);
  const picture = report.media.find(m => m.kind === 'annotated');
  const video = report.media.find(m => m.kind === 'video');
  const raw = report.media.find(m => m.kind === 'original');
  const key = m => `${m.path}:${m.sha256}`;
  const valid = { [key(picture)]: url(50) };
  const untrusted = { ...R.buildReview(config(), report, [], valid), id: 5, commit_id: head,
    state: 'COMMENTED', user: { login: 'pr-author', type: 'User' } };
  const attacker = new FakeAPI();
  attacker.reviews.push(untrusted);
  let uploads = 0;
  const result = await R.publish(config(), { api: attacker, evidence: f, mediaToken: 'ghp_user',
    upload: async () => url(++uploads) });
  assert.equal(uploads, 2);
  assert.equal(result.duplicate, false);
  assert.equal(attacker.posts, 1);
  assert.equal(attacker.updates, 0);
  assert.deepEqual(R.readMediaJournal(untrusted, config(), report).attachments, {});

  const payload = { version: 1, repository: config().repository, pr: 7, head, runId: 99,
    inlineRequested: true, attachments: [
      [key(picture), url(50)],
      [key(video), 'https://evil.test/asset.mp4'],
      [`${video.path}:${'0'.repeat(64)}`, url(51)],
      [`../escape.mp4:${video.sha256}`, url(52)],
      [key(raw), url(53)],
    ] };
  const trusted = { ...untrusted, user: { login: 'github-actions[bot]', type: 'Bot' } };
  trusted.body = trusted.body.replace(/<!-- ui-verification:media-journal v1 [A-Za-z0-9+/=]+ -->/,
    `<!-- ui-verification:media-journal v1 ${Buffer.from(JSON.stringify(payload)).toString('base64')} -->`);
  // Even making hostile URLs visible cannot bypass host/path/hash validation.
  trusted.body += '\n' + payload.attachments.map(entry => entry[1]).join('\n');
  assert.deepEqual(R.readMediaJournal(trusted, config(), report).attachments, valid);
  const api = new FakeAPI();
  api.reviews.push(trusted);
  const resumed = [];
  const fixed = await R.publish(config(), { api, evidence: f, mediaToken: 'ghp_user', state: { attachments: {} },
    upload: async ({ media }) => { resumed.push(media); return url(54); } });
  assert.equal(fixed.status, 'PASS');
  assert.deepEqual(resumed.map(m => m.kind), ['video']);
  assert.equal(api.posts, 0);
  assert.equal(api.updates, 1);
  assert.doesNotMatch(fixed.review.body, /evil\.test|escape\.mp4/);
  assert.deepEqual(Object.keys(R.readMediaJournal(fixed.review, config(), report).attachments).sort(),
    [key(picture), key(video)].sort());

  for (const encoded of ['!', 'A'.repeat(R.LIMITS.journal + 1),
    Buffer.from(JSON.stringify({ ...payload, head: 'c'.repeat(40) })).toString('base64')]) {
    const foreign = { ...trusted, body: trusted.body.replace(/<!-- ui-verification:media-journal v1 [A-Za-z0-9+/=]+ -->/,
      `<!-- ui-verification:media-journal v1 ${encoded} -->`) };
    assert.deepEqual(R.readMediaJournal(foreign, config(), report).attachments, {});
  }
});

test('reporter PUT failure and superseded head cannot report retry success', async () => {
  const f = fixture();
  const failed = new FakeAPI({ failPut: true });
  failed.reviews.push(storedReview({ files: new Map(), issues: ['download failed'] }));
  await assert.rejects(R.publish(config(), { api: failed, evidence: f }), /PUT 500/);
  assert.equal(failed.posts, 0);
  const superseded = new FakeAPI({ superseded: 2 });
  superseded.reviews.push(storedReview({ files: new Map(), issues: ['download failed'] }));
  await assert.rejects(R.publish(config(), { api: superseded, evidence: f }), /Superseded/);
  assert.equal(superseded.posts + superseded.updates, 0);
});

test('checkpoint mapping prevents duplicate uploads after a review API failure', async () => {
  const f = fixture();
  const api = new FakeAPI({ failPost: true });
  const state = { attachments: {} };
  let uploads = 0;
  const options = { api, evidence: f, state, mediaToken: 'ghp_user',
    upload: async () => url(++uploads), saveState: async () => {} };
  await assert.rejects(R.publish(config(), options), /API 500/);
  assert.equal(uploads, 2);
  api.options.failPost = false;
  const result = await R.publish(config(), options);
  assert.equal(uploads, 2);
  assert.equal(result.status, 'PASS');
});

test('readback corruption, missing media URL, wrong commit, and API errors fail nonzero', async () => {
  for (const corrupt of [
    r => ({ ...r, body: r.body.replace(head, 'c'.repeat(40)) }),
    r => ({ ...r, commit_id: 'c'.repeat(40) }),
    r => ({ ...r, body: r.body.replace(url(1), '') }),
    r => ({ ...r, state: 'APPROVED' }),
    r => ({ ...r, user: { login: 'pr-author', type: 'User' } }),
  ]) {
    const api = new FakeAPI({ readback: corrupt });
    await assert.rejects(R.publish(config(), { api, evidence: fixture(), mediaToken: 'ghp_user',
      upload: async () => url(1) }), /readback/);
  }
  await assert.rejects(R.publish(config(), { api: new FakeAPI({ failPost: true }), evidence: fixture() }), /API 500/);
});

test('raw fetch upload uses only documented GitHub endpoint, validated user auth and no redirects', async () => {
  const media = validate(fixture()).media[0];
  const calls = [];
  const fetcher = async (...args) => { calls.push(args); return new Response(JSON.stringify({ asset_url: url(1) })); };
  assert.equal(await R.uploadAttachment({ token: 'gho_example', repositoryId: 123, media, fetcher }), url(1));
  const [endpoint, init] = calls[0];
  const parsed = new URL(endpoint);
  assert.equal(parsed.origin, 'https://uploads.github.com');
  assert.equal(parsed.pathname, '/user-attachments/assets');
  assert.equal(parsed.searchParams.get('content_type'), 'image/png');
  assert.equal(parsed.searchParams.get('repository_id'), '123');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers.Authorization, 'Bearer gho_example');
  assert.equal(init.headers['Content-Type'], 'application/octet-stream');
  assert.equal(init.headers['X-GitHub-Api-Version'], '2022-11-28');
  for (const token of ['ghs_installation', 'ghu_appuser', '', 'arbitrary']) {
    await assert.rejects(R.uploadAttachment({ token, repositoryId: 123, media, fetcher }), /OAuth\/PAT/);
  }
  assert.equal(calls.length, 1);
  await assert.rejects(R.uploadAttachment({ token: 'ghp_user', repositoryId: 123, media,
    fetcher: async () => new Response('{}', { status: 403 }) }), /403/);
  for (const bad of ['https://evil.test/a', 'http://github.com/user-attachments/assets/abc',
    'https://github.com/user-attachments/assets/abc?redirect=evil',
    'https://user:pass@github.com/user-attachments/assets/abc',
    'https://github.com/user-attachments/assets/abc\n@all']) {
    assert.throws(() => R.attachmentURL(bad));
  }
});

test('review API paginates files/reviews, keeps credentials on api.github.com, and propagates failures', async () => {
  const calls = [];
  const api = new R.API({ token: 'ghs_report_only', fetcher: async (endpoint, init) => {
    calls.push({ endpoint, init });
    const page = new URL(endpoint).searchParams.get('page');
    return new Response(JSON.stringify(page === '1' ? Array.from({ length: 100 }, (_, id) => ({ id })) : [{ id: 100 }]));
  } });
  assert.equal((await api.pages('repos/example/private-fixture/pulls/7/reviews')).length, 101);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ghs_report_only');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  await assert.rejects(api.request('https://evil.test/'), /route/);
  const broken = new R.API({ token: 'secret', fetcher: async () => new Response('{}', { status: 500 }) });
  await assert.rejects(broken.request('repos/example/private-fixture'), /500/);
});

test('review and attachment fetch timeouts abort stalled requests without live calls', async () => {
  const hangingFetch = async (_endpoint, { signal }) => new Promise((_resolve, reject) => {
    // Keep a referenced test timer while AbortSignal.timeout's unref'ed timer
    // fires, and clean it up immediately on the expected abort.
    const keepAlive = setTimeout(() => reject(new Error('Timeout signal was not applied')), 2000);
    const aborted = () => { clearTimeout(keepAlive); reject(signal.reason); };
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
  });
  const api = new R.API({ token: 'ghs_report_only', fetcher: hangingFetch, timeoutMs: 1 });
  await assert.rejects(api.request('repos/example/private-fixture'), error => error.name === 'TimeoutError');
  await assert.rejects(R.uploadAttachment({ token: 'ghp_user', repositoryId: 123,
    media: validate(fixture()).media[0], fetcher: hangingFetch, timeoutMs: 1 }),
  error => error.name === 'TimeoutError');
});

test('CLI emits the actual bounded error reason, redacts credentials/paths and returns nonzero', async () => {
  const environment = { ...env(), GITHUB_TOKEN: 'legacy-secret-report-value', UI_MEDIA_UPLOAD_TOKEN: 'ghp_privateMediaValue' };
  const messages = [];
  const exitCode = await R.cli(environment, {
    run: async () => { throw new Error(`GitHub review API failed (403): ${environment.GITHUB_TOKEN} ${environment.UI_MEDIA_UPLOAD_TOKEN}\n::error:: C:\\private\\evidence.json /home/runner/secret`); },
    error: message => messages.push(message),
    log: () => assert.fail('failure must not log success'),
  });
  assert.equal(exitCode, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /GitHub review API failed \(403\)/);
  assert.doesNotMatch(messages[0], /legacy-secret-report-value|ghp_privateMediaValue|[\r\n]|C:\\private|\/home\/runner/);
  assert.ok(messages[0].startsWith('UI review reporter failed: '));
  assert.ok(messages[0].length <= 630);
  const long = R.safeErrorMessage(new Error('x'.repeat(10000)));
  assert.equal(long.length, 600);
  assert.doesNotMatch(R.safeErrorMessage(new Error('Bearer gho_userSecret')), /gho_userSecret/);
  const actualMainMessages = [];
  assert.equal(await R.cli({ ...env(), UI_HEAD: 'bad' }, { error: message => actualMainMessages.push(message) }), 1);
  assert.match(actualMainMessages[0], /Invalid UI_HEAD/);
});

test('maximum target presentation reserves bounded space for every media URL and artifact original', () => {
  const f = fixture();
  const report = validate(f);
  const story = { ...f.story, title: '<>'.repeat(500), actionText: '![]'.repeat(500),
    expected: '$'.repeat(500), observed: '@'.repeat(500) };
  report.claims = Array.from({ length: 800 }, () => ({ ...report.claims[0], claim: story.title }));
  report.diagnostics = Array.from({ length: 100 }, () => '*'.repeat(1000));
  report.findings = Array.from({ length: 80 }, () => finding(f, { title: '*'.repeat(1000) }));
  report.media = [];
  const attachments = {};
  for (let i = 0; i < R.LIMITS.targets; i++) {
    for (const original of validate(f).media) {
      const m = { ...original, path: `${crypto.randomUUID()}/${path.posix.basename(original.path)}`, target: `Target ${i}`, story };
      report.media.push(m);
      if (m.kind !== 'original') attachments[`${m.path}:${m.sha256}`] = url(Object.keys(attachments).length + 1);
    }
  }
  for (const mode of [{}, attachments]) {
    const review = R.buildReview(config(), report, [], mode);
    assert.ok(review.body.length <= R.LIMITS.body);
    assert.equal((review.body.match(/Preserved raw screenshot/g) || []).length, R.LIMITS.targets);
    assert.equal((review.body.match(/Actual feature recording/g) || []).length, R.LIMITS.targets);
    if (mode === attachments) {
      assert.equal(review.urls.length, 2 * R.LIMITS.targets);
      for (const mediaURL of Object.values(attachments)) assert.ok(review.body.includes(mediaURL));
    }
  }
});

test('bounded deterministic fuzz: malformed JSON/paths/markup cannot create a PASS or executable channel', () => {
  let seed = 0x12345678;
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  for (let i = 0; i < 300; i++) {
    const payload = Array.from({ length: 20 + next() % 80 }, () => String.fromCharCode(next() % 128)).join('');
    const safe = R.text(payload);
    assert.doesNotMatch(safe, /[<>@`\n\r]|!\[/);
    const evidence = { files: new Map([['collection.json', Buffer.from(payload)]]), issues: [] };
    assert.equal(validate(evidence).status, 'BLOCKED');
    const source = R.sourcePath(`../${payload}`);
    assert.equal(source, null);
    assert.ok(R.buildReview(config(), validate(evidence)).body.length <= R.LIMITS.body);
  }
});
