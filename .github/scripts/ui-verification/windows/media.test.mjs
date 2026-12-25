// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
// All native boundaries are mocked. Structural MP4 bytes below are NOT playable
// video or UI evidence; they exist only in disposable unit-test directories.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createMediaSession } from './media.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const request = (action, values = {}) => ({ receiptId: crypto.randomUUID(), target: 'settings', action, ...values });
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const box = (kind, contents) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(contents.length + 8);
  head.write(kind, 4, 'ascii');
  return Buffer.concat([head, contents]);
};
const mp4 = () => Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0isom')), box('mdat', Buffer.from([1, 2, 3])), box('moov', Buffer.alloc(8))]);

// Small, valid, solid-colour PNG fixture, not a reconstruction of application UI.
function png(width = 120, height = 80) {
  function chunk(kind, data) {
    const body = Buffer.concat([Buffer.from(kind), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const head = Buffer.alloc(4), tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([head, body, tail]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

function harness(t, behavior = {}, dependencies = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), behavior.unicodePath ? 'powertoys-media-测试-' : 'powertoys-media-test-'));
  const config = { outputRoot: dir, sourceRoot: dir, pwsh: 'trusted-pwsh.exe', winappPath: 'pinned-winapp.exe', workflowId: 'workflow-test' };
  const env = { WINAPP_UI_WORKFLOW_ID: 'workflow-test', SystemRoot: 'C:\\Windows' };
  const calls = [];
  function spawn(executable, args, options) {
    const script = args.find(arg => /Prepare-CaptureWindow\.ps1$|Annotate-Screenshot\.ps1$/.test(arg));
    const record = executable === config.winappPath;
    const output = args[args.indexOf(record ? '-o' : '-OutputPath') + 1];
    const receiptDir = record ? path.dirname(output) : script?.endsWith('Annotate-Screenshot.ps1')
      ? path.dirname(output) : fs.readdirSync(dir).map(entry => path.join(dir, entry))
        .find(entry => fs.existsSync(path.join(entry, 'command.json')) && JSON.parse(fs.readFileSync(path.join(entry, 'command.json'))).commands.at(-1)?.arguments?.includes(script));
    for (const filename of ['request.json', 'command.json', 'stdout.log', 'stderr.log']) {
      assert.ok(fs.existsSync(path.join(receiptDir, filename)), `${filename} persisted before native call`);
    }
    assert.equal(options.shell, false);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.deepEqual(options.env, env, 'exact filtered shared-workflow environment, not process.env');
    assert.equal(options.cwd, dir);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.finished = false;
    child.finish = code => {
      if (child.finished) return;
      child.finished = true;
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code, null);
    };
    child.kill = () => {
      child.kills++;
      child.finish(null);
      return true;
    };
    child.kills = 0;
    child.input = '';
    const emitText = (stream, text) => {
      if (behavior.byteChunks) for (const byte of Buffer.from(text, 'utf8')) stream.write(Buffer.from([byte]));
      else stream.write(text);
    };
    child.stdin = new Writable({
      write(chunk, _, callback) { child.input += chunk; callback(); },
      final(callback) {
        callback();
        if (!record || behavior.hangStop) return;
        setImmediate(() => {
          if (child.finished) return;
          const bytes = behavior.mp4 ?? mp4();
          fs.writeFileSync(output, bytes);
          const result = { path: output, durationSec: 0, fps: 8, frames: 16, width: 120, height: 80,
            fileSize: bytes.length, codec: 'h264', elapsedMs: 2000, stopReason: 'cancelled', ...behavior.result };
          emitText(child.stdout, behavior.finalText ?? JSON.stringify(result, null, 2));
          child.finish(behavior.exitCode ?? 0);
        });
      },
    });
    const call = { executable, args, options, child, output, receiptDir, script };
    calls.push(call);
    if (behavior.spawnThrows && record) throw new Error('Mock spawn failure');
    setImmediate(() => {
      if (child.finished) return;
      if (record) {
        if (behavior.spawnError) { child.emit('error', new Error('Mock ENOENT')); return; }
        if (behavior.earlyExit) { child.stderr.write('encoder failed\n'); child.finish(1); return; }
        if (behavior.noReady) { fs.writeFileSync(output, mp4()); return; }
        const event = JSON.stringify({ event: 'recording-started', path: output, fps: 8, durationSec: 0, ...behavior.ready });
        if (behavior.stdoutReady) { child.stdout.write(event + '\n'); return; }
        if (behavior.nativeError) { child.stderr.write('{"error":{"code":"encoder"}}\n'); return; }
        emitText(child.stderr, 'diagnostic preface\n' + event.slice(0, 20));
        emitText(child.stderr, event.slice(20) + '\r\n');
      } else if (script?.endsWith('Prepare-CaptureWindow.ps1')) {
        if (behavior.prepareExit) { child.stderr.write('foreground denied\n'); child.finish(1); return; }
        child.stdout.write(JSON.stringify({ appPid: Number(args.at(-1)), hwnd: '12345',
          bounds: { x: -1600, y: 0, width: 1600, height: 900 }, ...behavior.window }));
        child.finish(0);
      } else {
        if (behavior.renderExit) { child.stderr.write('render failed\n'); child.finish(1); return; }
        const source = args[args.indexOf('-SourcePath') + 1];
        if (behavior.mutateSource) fs.appendFileSync(source, 'changed');
        fs.writeFileSync(output, behavior.annotatedPng ?? png(680, 300));
        child.stdout.write(JSON.stringify({ width: 680, height: 300 }));
        child.finish(0);
      }
    });
    return child;
  }
  const session = createMediaSession(config, env, { spawn, readyTimeoutMs: 100, stopTimeoutMs: 100,
    commandTimeoutMs: 100, cleanupTimeoutMs: 10, ...dependencies });
  t.after(async () => { await session.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  const start = () => request('record_start', { appPid: 4321 });
  const stop = () => request('record_stop');
  const screenshotReceipt = crypto.randomUUID();
  function annotation(values = {}) {
    const sourceDir = path.join(dir, screenshotReceipt);
    fs.mkdirSync(sourceDir, { recursive: true });
    if (!fs.existsSync(path.join(sourceDir, 'screenshot.png'))) fs.writeFileSync(path.join(sourceDir, 'screenshot.png'), png());
    return request('annotate', { screenshotReceipt, title: 'Settings behavior', actionText: 'Click the toggle',
      expected: 'The toggle is on', observed: 'The toggle is on', highlights: [{ x: 5, y: 6, width: 40, height: 20, label: 'Enabled toggle' }], ...values });
  }
  return { dir, config, env, calls, session, start, stop, annotation };
}

test('requires a shared workflow identity and rejects mismatch, never a private recording owner', () => {
  assert.throws(() => createMediaSession({}, {}), /WINAPP_UI_WORKFLOW_ID/);
  assert.throws(() => createMediaSession({ workflowId: 'other' }, { WINAPP_UI_WORKFLOW_ID: 'stable' }), /mismatch/);
});

test('prepares exact PID before pinned native recording; stderr first-frame readiness keeps stdin open', async t => {
  const h = harness(t);
  const start = h.start();
  const before = Date.now();
  const result = await h.session.start(start);
  assert.equal(result.receiptId, start.receiptId);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.appPid, 4321);
  assert.deepEqual(result.artifacts, []);
  assert.ok(Date.parse(result.data.startedAt) >= before);
  assert.equal(h.calls[0].executable, h.config.pwsh);
  assert.ok(h.calls[0].args.some(arg => arg.endsWith('Prepare-CaptureWindow.ps1')));
  const record = h.calls[1];
  assert.deepEqual(record.args, ['ui', 'record', '-a', '4321', '--fps', '8', '--max-edge', '1600',
    '--capture-screen', '-o', path.join(h.dir, start.receiptId, 'recording.mp4'), '--json']);
  assert.equal(record.child.stdin.writableEnded, false);
  assert.equal(record.child.input, '');
  const window = JSON.parse(fs.readFileSync(path.join(h.dir, start.receiptId, 'capture-window.json')));
  assert.deepEqual(window.bounds, result.data.window.bounds);
});

test('stop finalizes via newline, validates final JSON/container, moves only MP4 to stop receipt', async t => {
  const h = harness(t);
  const start = h.start(), stop = h.stop();
  const started = await h.session.start(start);
  const result = await h.session.stop(stop);
  assert.equal(result.receiptId, stop.receiptId);
  assert.deepEqual(result.data, { startReceiptId: start.receiptId, appPid: 4321,
    startedAt: started.data.startedAt, endedAt: result.data.endedAt, frames: 16, width: 120, height: 80,
    elapsedMs: 2000, codec: 'h264' });
  assert.ok(Date.parse(result.data.endedAt) >= Date.parse(result.data.startedAt));
  assert.deepEqual(result.artifacts, [{ name: 'recording.mp4' }]);
  assert.equal(h.calls[1].child.input, '\n');
  assert.equal(fs.existsSync(path.join(h.dir, start.receiptId, 'recording.mp4')), false);
  assert.ok(fs.readFileSync(path.join(h.dir, stop.receiptId, 'recording.mp4')).equals(mp4()));
  const startDir = path.join(h.dir, start.receiptId);
  assert.match(fs.readFileSync(path.join(startDir, 'stderr.log'), 'utf8'), /recording-started/);
  assert.match(fs.readFileSync(path.join(startDir, 'stdout.log'), 'utf8'), /"frames": 16/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(startDir, 'command.json'))).commands.length, 2);
  await h.session.start(h.start()); // A successfully stopped session can record the next behavior.
});

for (const [label, behavior, expected] of [
  ['file existence is not readiness', { noReady: true }, /recording-started/],
  ['stdout is not the readiness channel', { stdoutReady: true }, /recording-started/],
  ['wrong native readiness path', { ready: { path: 'other.mp4' } }, /identity mismatch/],
  ['wrong native readiness fps', { ready: { fps: 15 } }, /identity mismatch/],
  ['early native failure', { earlyExit: true }, /before readiness/],
  ['native JSON error', { nativeError: true }, /reported an error/],
  ['spawn error', { spawnError: true }, /ENOENT/],
  ['synchronous spawn failure', { spawnThrows: true }, /spawn failure/],
  ['window preparation failure', { prepareExit: true }, /Prepare-CaptureWindow.ps1 exited 1/],
  ['wrong prepared PID', { window: { appPid: 999 } }, /prepared PID/],
]) {
  test(label + ' fails explicitly with pre-existing diagnostics', async t => {
    const h = harness(t, behavior, { readyTimeoutMs: 20 });
    const start = h.start();
    await assert.rejects(h.session.start(start), expected);
    for (const name of ['request.json', 'command.json', 'stdout.log', 'stderr.log']) assert.ok(fs.existsSync(path.join(h.dir, start.receiptId, name)));
    if (h.calls[1]?.child && !behavior.spawnThrows) assert.ok(h.calls[1].child.finished || behavior.spawnError);
  });
}

test('unexpected post-readiness exit, even exit0, cannot become successful stop', async t => {
  const h = harness(t);
  await h.session.start(h.start());
  h.calls[1].child.finish(0);
  await tick();
  await assert.rejects(h.session.stop(h.stop()), /unexpectedly/);
});

test('UTF-8 paths split at every pipe byte still match readiness and final output identity', async t => {
  const h = harness(t, { unicodePath: true, byteChunks: true });
  const start = h.start();
  await h.session.start(start);
  const result = await h.session.stop(h.stop());
  assert.equal(result.exitCode, 0);
  assert.match(fs.readFileSync(path.join(h.dir, start.receiptId, 'stderr.log'), 'utf8'), /测试/);
});

test('ten-minute watchdog is a failure, not a successful implicit duration', async t => {
  const h = harness(t, {}, { maxRecordingMs: 15 });
  await h.session.start(h.start());
  await sleep(40);
  await assert.rejects(h.session.stop(h.stop()), /capture bound/);
  assert.equal(h.calls[1].child.stdin.writableEnded, true);
});

test('close is idempotent and cleans only its owned recorder, with forced bounded cleanup', async t => {
  const h = harness(t, { hangStop: true }, { cleanupTimeoutMs: 5 });
  await h.session.start(h.start());
  await h.session.close();
  await h.session.close();
  assert.equal(h.calls[1].child.kills, 1);
  assert.equal(h.calls[0].child.kills, 0);
  await assert.rejects(h.session.start(h.start()), /closed/);
});

test('invalid target/duplicate start does not terminate the active recorder; argument rejection is recoverable', async t => {
  const h = harness(t);
  await assert.rejects(h.session.start({ ...h.start(), appPid: -1 }), /appPid/);
  assert.equal(h.calls.length, 0);
  await h.session.start(h.start());
  await assert.rejects(h.session.start(h.start()), /already owned/);
  await assert.rejects(h.session.stop({ ...h.stop(), target: 'other' }), /No owned recorder/);
  assert.equal(h.calls[1].child.stdin.writableEnded, false);
  await h.session.stop(h.stop());
});

for (const [label, behavior, expected] of [
  ['zero frames', { result: { frames: 0 } }, /Invalid final/],
  ['zero width', { result: { width: 0 } }, /Invalid final/],
  ['zero height', { result: { height: 0 } }, /Invalid final/],
  ['zero elapsed', { result: { elapsedMs: 0 } }, /Invalid final/],
  ['wrong codec', { result: { codec: 'vp9' } }, /Invalid final/],
  ['wrong output identity', { result: { path: 'elsewhere' } }, /Invalid final/],
  ['not manual stop', { result: { stopReason: 'duration' } }, /Invalid final/],
  ['size mismatch', { result: { fileSize: 1 } }, /size mismatch/],
  ['failure exit', { exitCode: 1 }, /exited 1/],
  ['invalid final JSON', { finalText: '{}' }, /Invalid final/],
  ['missing moov', { mp4: Buffer.concat([box('ftyp', Buffer.alloc(8)), box('mdat', Buffer.from([1]))]) }, /not finalized/],
  ['missing mdat', { mp4: Buffer.concat([box('ftyp', Buffer.alloc(8)), box('moov', Buffer.alloc(8))]) }, /not finalized/],
  ['truncated box', { mp4: mp4().subarray(0, -1) }, /Truncated/],
  ['empty mdat', { mp4: Buffer.concat([box('ftyp', Buffer.alloc(8)), box('mdat', Buffer.alloc(0)), box('moov', Buffer.alloc(8))]) }, /Invalid MP4/],
  ['finalization hang', { hangStop: true }, /Timed out finalizing/],
]) {
  test('stop rejects ' + label + ' without publishing a successful artifact', async t => {
    const h = harness(t, behavior, { stopTimeoutMs: 20 });
    await h.session.start(h.start());
    const stop = h.stop();
    await assert.rejects(h.session.stop(stop), expected);
    assert.equal(fs.existsSync(path.join(h.dir, stop.receiptId, 'recording.mp4')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, stop.receiptId, 'command.json'))).commands[0].state, 'failed');
  });
}

test('annotate invokes trusted tokenless script with bounded story, preserves raw bytes/hash, emits only annotated PNG', async t => {
  const h = harness(t);
  const annotation = h.annotation({ modelSource: 'DO-NOT-PERSIST', script: 'DO-NOT-PERSIST' });
  const source = path.join(h.dir, annotation.screenshotReceipt, 'screenshot.png');
  const raw = fs.readFileSync(source);
  const result = await h.session.annotate(annotation);
  assert.deepEqual(result.artifacts, [{ name: 'annotated.png' }]);
  for (const key of ['screenshotReceipt', 'title', 'actionText', 'expected', 'observed']) assert.equal(result.data[key], annotation[key]);
  assert.equal(result.data.sourceSha256, digest(raw));
  assert.ok(fs.readFileSync(source).equals(raw));
  const dir = path.join(h.dir, annotation.receiptId);
  const story = JSON.parse(fs.readFileSync(path.join(dir, 'story.json')));
  assert.equal(story.sourceReceipt, annotation.screenshotReceipt);
  assert.equal(story.sourceSha256, digest(raw));
  assert.deepEqual(story.imageBounds, { width: 120, height: 80 });
  assert.deepEqual(story.highlights, annotation.highlights);
  assert.deepEqual(h.calls[0].args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(root, 'Annotate-Screenshot.ps1'), '-MetadataPath', path.join(dir, 'story.json'),
    '-SourcePath', source, '-OutputPath', path.join(dir, 'annotated.png')]);
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), 'utf8'), /DO-NOT-PERSIST|SystemRoot|workflow-test/);
  }
});

test('annotation failure retains rendering command and both streams', async t => {
  const h = harness(t, { renderExit: true });
  const annotation = h.annotation();
  await assert.rejects(h.session.annotate(annotation), /Annotate-Screenshot.ps1 exited 1/);
  const dir = path.join(h.dir, annotation.receiptId);
  assert.match(fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8'), /render failed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'command.json'))).commands[0].exitCode, 1);
});

test('source mutation and bogus renderer output are rejected', async t => {
  const first = harness(t, { mutateSource: true });
  await assert.rejects(first.session.annotate(first.annotation()), /Raw screenshot changed/);
  const second = harness(t, { annotatedPng: Buffer.from('not PNG') });
  await assert.rejects(second.session.annotate(second.annotation()), /Invalid PNG/);
});

test('receipt traversal, source traversal and re-used receipt IDs are rejected before native calls', async t => {
  const h = harness(t);
  await assert.rejects(h.session.start({ ...h.start(), receiptId: '../outside' }), /identity/);
  await assert.rejects(h.session.annotate(h.annotation({ screenshotReceipt: '../outside' })), /screenshot receipt/);
  const invalid = { ...h.start(), appPid: 0 };
  await assert.rejects(h.session.start(invalid), /appPid/);
  await assert.rejects(h.session.start({ ...invalid, appPid: 4321 }), /EEXIST/);
  assert.equal(h.calls.length, 0);
});

test('bounded deterministic fuzz cases reject invalid pixel rectangles and stories before rendering', async t => {
  const h = harness(t);
  const invalid = [-100, -1, 0.1, NaN, Infinity, '2', null, 2 ** 53];
  for (const key of ['x', 'y', 'width', 'height']) {
    for (const value of invalid) {
      const rect = { x: 1, y: 1, width: 10, height: 10, label: 'test', [key]: value };
      await assert.rejects(h.session.annotate(h.annotation({ highlights: [rect] })), /Highlight/);
    }
  }
  for (const rect of [{ x: 119, y: 0, width: 2, height: 1, label: 'x' },
    { x: 0, y: 79, width: 1, height: 2, label: 'x' }, { x: 0, y: 0, width: 0, height: 1, label: 'x' }]) {
    await assert.rejects(h.session.annotate(h.annotation({ highlights: [rect] })), /Highlight/);
  }
  for (const title of ['', ' ', '\0', 'x'.repeat(4001)]) await assert.rejects(h.session.annotate(h.annotation({ title })), /story title/);
  await assert.rejects(h.session.annotate(h.annotation({ highlights: Array(33).fill({}) })), /highlights/);
  let seed = 0x1234abcd;
  for (let i = 0; i < 64; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const rect = { x: seed % 120, y: (seed >>> 8) % 80, width: 121 + (seed % 10000), height: 1, label: 'seeded overflow' };
    await assert.rejects(h.session.annotate(h.annotation({ highlights: [rect] })), /Highlight/);
  }
  assert.equal(h.calls.length, 0);
});

test('seeded malformed MP4 sizes fail boundedly without treating partial files as evidence', async t => {
  let seed = 0x87654321;
  for (let i = 0; i < 12; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const bytes = mp4();
    bytes.writeUInt32BE(bytes.length + 1 + seed % 65536, 0);
    const h = harness(t, { mp4: bytes });
    await h.session.start(h.start());
    await assert.rejects(h.session.stop(h.stop()), /Truncated MP4/);
  }
});

test('malformed PNG headers/dimensions fail without native rendering', async t => {
  const h = harness(t);
  for (const bytes of [Buffer.alloc(64), png(1, 1).subarray(0, 20), Buffer.from(png())]) {
    const annotation = h.annotation();
    if (bytes.length > 33 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) bytes.writeUInt32BE(0xffffffff, 16);
    fs.writeFileSync(path.join(h.dir, annotation.screenshotReceipt, 'screenshot.png'), bytes);
    await assert.rejects(h.session.annotate(annotation), /PNG/);
  }
  assert.equal(h.calls.length, 0);
});

test('trusted PowerShell scripts parse without running Win32, GDI, or application code', () => {
  const command = '$errors = $null; $tokens = $null; foreach ($file in $args) { ' +
    '[void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors); ' +
    'if ($errors.Count) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 } }';
  // -File would execute the scripts; Parser.ParseFile only reads syntax.
  const encoded = Buffer.from(command.replace('$args', `@('${path.join(root, 'Prepare-CaptureWindow.ps1').replaceAll("'", "''")}', '${path.join(root, 'Annotate-Screenshot.ps1').replaceAll("'", "''")}')`), 'utf16le').toString('base64');
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const prepare = fs.readFileSync(path.join(root, 'Prepare-CaptureWindow.ps1'), 'utf8');
  assert.match(prepare, /GetWindowThreadProcessId/);
  assert.match(prepare, /Assert-ExactWindow/);
  assert.match(prepare, /StartTime/);
  assert.doesNotMatch(prepare, /Get-Process|SendKeys|taskkill|Stop-Process/);
  const annotate = fs.readFileSync(path.join(root, 'Annotate-Screenshot.ps1'), 'utf8');
  assert.match(annotate, /DrawImageUnscaled\(\$raw, 0, 0\)/);
  assert.match(annotate, /StringTrimming\]::None/);
  assert.match(annotate, /MeasureString/);
  assert.match(annotate, /exceeds rendering budget; shorten metadata/);
  assert.match(annotate, /\$owned\[\$i\]\.Dispose\(\)/);
});
