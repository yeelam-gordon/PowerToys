// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const positive = value => Number.isSafeInteger(value) && value > 0;
const json = value => JSON.stringify(value, null, 2);
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function pngBounds(filename) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 33 || stat.size > 25_000_000) throw new Error('Invalid PNG file');
  const bytes = fs.readFileSync(filename);
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Invalid PNG header');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!positive(width) || !positive(height) || width > 16384 || height > 16384 || width * height > 64_000_000) {
    throw new Error('PNG dimensions exceed rendering budget');
  }
  return { width, height, sha256: sha256(bytes) };
}

// Container sanity, not a decoder: reject missing/truncated/unfinalized top-level boxes.
// The codec is also checked against the native encoder's final JSON.
function finalizedMp4(filename, reportedSize) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== reportedSize) throw new Error('Recording file size mismatch');
  const fd = fs.openSync(filename, 'r');
  const seen = new Set();
  try {
    let offset = 0;
    while (offset < stat.size) {
      const header = Buffer.alloc(16);
      if (fs.readSync(fd, header, 0, Math.min(16, stat.size - offset), offset) < 8) throw new Error('Truncated MP4 header');
      const kind = header.toString('ascii', 4, 8);
      let size = header.readUInt32BE(0), headerSize = 8;
      if (size === 1) {
        if (stat.size - offset < 16) throw new Error('Truncated extended MP4 header');
        const large = header.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Oversized MP4 box');
        size = Number(large);
        headerSize = 16;
      } else if (size === 0) size = stat.size - offset;
      if (size < headerSize || offset + size > stat.size) throw new Error('Truncated MP4 box');
      if (offset === 0 && kind !== 'ftyp') throw new Error('MP4 is missing initial ftyp');
      if (['ftyp', 'moov', 'mdat'].includes(kind)) {
        if (seen.has(kind) || size - headerSize < (kind === 'mdat' ? 1 : 8)) throw new Error(`Invalid MP4 ${kind}`);
        seen.add(kind);
      }
      offset += size;
    }
    if (!['ftyp', 'moov', 'mdat'].every(kind => seen.has(kind))) throw new Error('MP4 is not finalized (ftyp/moov/mdat required)');
  } finally { fs.closeSync(fd); }
}

/**
 * One owned recorder per session. env is the parent's filtered environment; its
 * stable WINAPP_UI_WORKFLOW_ID MUST also be used for concurrent winapp UI calls.
 * dependencies is an import-only test seam, never read from config.
 */
export function createMediaSession(config, env, dependencies = {}) {
  if (!env?.WINAPP_UI_WORKFLOW_ID?.trim()) throw new Error('Stable WINAPP_UI_WORKFLOW_ID is required');
  if (config.workflowId !== undefined && config.workflowId !== env.WINAPP_UI_WORKFLOW_ID) throw new Error('Media workflow identity mismatch');
  const nativeEnv = { ...env };
  const launch = dependencies.spawn ?? spawn;
  const readyMs = dependencies.readyTimeoutMs ?? 30_000;
  const stopMs = dependencies.stopTimeoutMs ?? 30_000;
  const commandMs = dependencies.commandTimeoutMs ?? 30_000;
  const maximumMs = dependencies.maxRecordingMs ?? 600_000;
  const cleanupMs = dependencies.cleanupTimeoutMs ?? 5_000;
  const outputRoot = path.resolve(config.outputRoot);
  fs.mkdirSync(outputRoot, { recursive: true });
  let active, closed = false, queue = Promise.resolve();
  const serial = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  const response = (request, data, output = '', artifacts = []) => ({ receiptId: request.receiptId, exitCode: 0, data, output, artifacts });

  function diagnostics(request, action) {
    if (closed) throw new Error('Media session is closed');
    if (typeof request?.receiptId !== 'string' || !uuid.test(request.receiptId) || request.action !== action ||
        typeof request.target !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(request.target)) throw new Error('Invalid media request identity');
    const dir = path.join(outputRoot, request.receiptId);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== path.join(fs.realpathSync(outputRoot), request.receiptId)) {
      throw new Error('Receipt directory must be owned and contained');
    }
    // Never serialize the caller object, config, environment, scripts, or model source.
    const safe = { receiptId: request.receiptId, target: request.target, action };
    if (action === 'record_start' && Number.isSafeInteger(request.appPid)) safe.appPid = request.appPid;
    if (action === 'annotate' && typeof request.screenshotReceipt === 'string' && uuid.test(request.screenshotReceipt)) safe.screenshotReceipt = request.screenshotReceipt;
    fs.writeFileSync(path.join(dir, 'request.json'), json(safe), { flag: 'wx' });
    fs.writeFileSync(path.join(dir, 'stdout.log'), '', { flag: 'wx' });
    fs.writeFileSync(path.join(dir, 'stderr.log'), '', { flag: 'wx' });
    const metadata = { receiptId: request.receiptId, action, commands: [] };
    const save = () => fs.writeFileSync(path.join(dir, 'command.json'), json(metadata));
    save();
    return { dir, metadata, save };
  }

  function command(diag, executable, args, onLine = () => {}) {
    const info = { executable, arguments: args, startedAt: new Date().toISOString(), endedAt: null, exitCode: null, state: 'running' };
    diag.metadata.commands.push(info);
    diag.save(); // All four diagnostic files exist BEFORE spawn (including spawn failure).
    const run = { child: null, stdout: '', error: null, exited: false };
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
    let finish;
    run.done = new Promise(resolve => { finish = resolve; });
    const complete = (code, signal) => {
      if (run.exited) return;
      run.exited = true;
      run.code = code;
      run.stdout += stdoutDecoder.end();
      info.endedAt = new Date().toISOString();
      info.exitCode = code;
      info.signal = signal ?? null;
      info.state = run.error || code !== 0 ? 'failed' : 'completed';
      if (run.error) info.error = run.error.message;
      try { diag.save(); } catch (error) { run.error ??= error; }
      finish(run);
    };
    const fail = error => {
      run.error ??= error;
      try { run.child?.kill(); } catch { /* Preserve primary stream/encoder failure. */ }
    };
    let bytes = 0, lines = '';
    const collect = (chunk, stderr) => {
      try {
        fs.appendFileSync(path.join(diag.dir, stderr ? 'stderr.log' : 'stdout.log'), chunk);
        bytes += chunk.length;
        if (bytes > 2_000_000) { fail(new Error('Native media output limit exceeded')); return; }
        if (!stderr) { run.stdout += stdoutDecoder.write(chunk); return; }
        // v0.7.1 readiness is compact one-line JSON on stderr. Decode across
        // arbitrary pipe chunks, including UTF-8 output paths and native diagnostics.
        lines += stderrDecoder.write(chunk);
        let newline;
        while ((newline = lines.indexOf('\n')) !== -1) {
          const line = lines.slice(0, newline).trim();
          lines = lines.slice(newline + 1);
          onLine(line);
        }
      } catch (error) { fail(error); }
    };
    try {
      run.child = launch(executable, args, {
        cwd: config.sourceRoot, env: nativeEnv, shell: false, windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      run.child.stdout.on('data', chunk => collect(chunk, false));
      run.child.stderr.on('data', chunk => collect(chunk, true));
      run.child.stdin.on('error', error => fail(error));
      run.child.on('error', error => { run.error ??= error; complete(null, null); });
      run.child.on('close', complete);
    } catch (error) { run.error = error; complete(null, null); }
    return run;
  }

  async function cleanup(run) {
    if (!run || run.exited) return;
    try { run.child.stdin.end('\n'); } catch { /* Force termination below if the pipe is gone. */ }
    try { await within(run.done, cleanupMs, 'Recorder cleanup timed out'); }
    catch {
      // Only our direct pinned native child; never process names or unrelated UI processes.
      run.child.kill();
      try { await within(run.done, cleanupMs, 'Recorder did not exit after termination'); } catch { /* Best effort only. */ }
    }
  }

  async function runScript(diag, filename, args) {
    const run = command(diag, config.pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(scripts, filename), ...args]);
    run.child?.stdin.end();
    try {
      await within(run.done, commandMs, `${filename} timed out`);
      if (run.error) throw run.error;
      if (run.code !== 0) throw new Error(`${filename} exited ${run.code}; see stderr.log`);
      return JSON.parse(run.stdout.replace(/^\uFEFF/, ''));
    } catch (error) {
      diag.metadata.failure = error.message;
      try { diag.save(); } catch { /* Preserve primary script/transport failure. */ }
      await cleanup(run).catch(() => {});
      throw error;
    }
  }

  async function start(request) {
    const diag = diagnostics(request, 'record_start');
    if (active) throw new Error('A recorder is already owned by this session; stop it first');
    if (!positive(request.appPid) || request.appPid > 2147483647) throw new Error('Invalid launched appPid');
    const prepare = async () => runScript(diag, 'Prepare-CaptureWindow.ps1', ['-AppPid', String(request.appPid)]);
    const window = await (dependencies.prepare ? dependencies.prepare({ appPid: request.appPid, prepare }) : prepare());
    if (window.appPid !== request.appPid || !/^[1-9]\d*$/.test(String(window.hwnd)) ||
        !window.bounds || !Number.isInteger(window.bounds.x) || !Number.isInteger(window.bounds.y) ||
        !positive(window.bounds.width) || !positive(window.bounds.height)) throw new Error('Invalid prepared PID/window bounds');
    fs.writeFileSync(path.join(diag.dir, 'capture-window.json'), json(window), { flag: 'wx' });
    const filename = path.join(diag.dir, 'recording.mp4');
    let signalReady;
    const ready = new Promise(resolve => { signalReady = resolve; });
    const record = { request: { receiptId: request.receiptId, target: request.target, appPid: request.appPid },
      diag, filename, window, startedAt: null, failure: null, stopping: false, timer: null };
    // Verified against microsoft/winappCli v0.7.1 Commands/UiRecordCommand.cs
    // and Helpers/UiJsonContext.cs: event="recording-started", path, fps, durationSec.
    // Capture the prepared target's screen region, including flyouts/overlays;
    // -a remains the exact launched PID, never a whole-desktop recording.
    record.run = command(diag, config.winappPath, ['ui', 'record', '-a', String(request.appPid),
      '--fps', '8', '--max-edge', '1600', '--capture-screen', '-o', filename, '--json'], line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.error) throw new Error('Native recorder reported an error; see stderr.log');
      if (event.event !== 'recording-started') return;
      if (event.path !== filename || event.fps !== 8 || event.durationSec !== 0) throw new Error('Native recording readiness identity mismatch');
      if (!record.startedAt) {
        record.startedAt = new Date().toISOString();
        signalReady();
      }
    });
    active = record;
    record.run.done.then(() => {
      if (!record.stopping) record.failure ??= new Error('Recorder exited unexpectedly before stop');
      clearTimeout(record.timer);
    });
    try {
      await within(Promise.race([ready, record.run.done.then(run => {
        throw run.error ?? new Error(`Recorder exited before readiness (${run.code})`);
      })]), readyMs, 'Timed out awaiting native recording-started event on stderr');
      if (record.run.exited || record.run.error) throw record.run.error ?? record.failure;
      diag.metadata.readyAt = record.startedAt;
      diag.save();
      record.timer = setTimeout(() => {
        record.failure = new Error('Recording exceeded the ten-minute capture bound');
        record.stopping = true;
        diag.metadata.failure = record.failure.message;
        try { diag.save(); } catch { /* Preserve primary timeout. */ }
        void cleanup(record.run).catch(() => {});
      }, maximumMs);
      return response(request, { appPid: request.appPid, startedAt: record.startedAt, window }, 'Native recording is capturing frames');
    } catch (error) {
      record.failure = error;
      record.stopping = true;
      diag.metadata.failure = error.message;
      try { diag.save(); } catch { /* Preserve primary startup failure. */ }
      await cleanup(record.run).catch(() => {});
      throw error;
    }
  }

  async function stop(request) {
    const diag = diagnostics(request, 'record_stop');
    const record = active;
    if (!record || record.request.target !== request.target) throw new Error('No owned recorder for this target');
    const info = { operation: 'stdin-newline', startReceiptId: record.request.receiptId,
      startedAt: new Date().toISOString(), endedAt: null, state: 'stopping' };
    diag.metadata.commands.push(info);
    diag.save();
    try {
      if (record.failure) throw record.failure;
      if (record.run.exited) throw new Error('Recorder exited unexpectedly before stop');
      record.stopping = true;
      clearTimeout(record.timer);
      record.run.child.stdin.end('\n'); // Unbounded native recording finalizes on newline/EOF.
      await within(record.run.done, stopMs, 'Timed out finalizing native recording');
      const endedAt = new Date().toISOString();
      if (record.run.error) throw record.run.error;
      if (record.run.code !== 0) throw new Error(`Native recorder exited ${record.run.code}; see start receipt streams`);
      const result = JSON.parse(record.run.stdout.replace(/^\uFEFF/, ''));
      if (result.path !== record.filename || result.codec !== 'h264' ||
          !['frames', 'width', 'height', 'elapsedMs', 'fileSize'].every(key => positive(result[key])) ||
          result.fps !== 8 || result.durationSec !== 0 || result.stopReason !== 'cancelled') {
        throw new Error('Invalid final native recording result (partial/empty/not manually stopped)');
      }
      finalizedMp4(record.filename, result.fileSize);
      fs.renameSync(record.filename, path.join(diag.dir, 'recording.mp4'));
      fs.appendFileSync(path.join(diag.dir, 'stdout.log'), json(result) + '\n');
      info.endedAt = endedAt;
      info.exitCode = 0;
      info.state = 'completed';
      diag.save();
      active = null;
      return response(request, { startReceiptId: record.request.receiptId, appPid: record.request.appPid,
        startedAt: record.startedAt, endedAt, frames: result.frames, width: result.width, height: result.height,
        elapsedMs: result.elapsedMs, codec: 'h264' }, record.run.stdout, [{ name: 'recording.mp4' }]);
    } catch (error) {
      record.failure ??= error;
      record.stopping = true;
      clearTimeout(record.timer);
      info.state = 'failed';
      info.error = error.message;
      info.endedAt = new Date().toISOString();
      try { diag.save(); } catch { /* Keep primary failure. */ }
      await cleanup(record.run).catch(() => {});
      throw error;
    }
  }

  async function annotate(request) {
    const diag = diagnostics(request, 'annotate');
    if (typeof request.screenshotReceipt !== 'string' || !uuid.test(request.screenshotReceipt) ||
        request.screenshotReceipt === request.receiptId) throw new Error('Invalid screenshot receipt');
    const sourceDir = path.join(outputRoot, request.screenshotReceipt);
    if (fs.lstatSync(sourceDir).isSymbolicLink() ||
        fs.realpathSync(sourceDir) !== path.join(fs.realpathSync(outputRoot), request.screenshotReceipt)) throw new Error('Screenshot directory is not contained');
    const source = path.join(sourceDir, 'screenshot.png');
    const bounds = pngBounds(source);
    for (const key of ['title', 'actionText', 'expected', 'observed']) {
      if (typeof request[key] !== 'string' || !request[key].trim() || request[key].length > 4000 ||
          /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(request[key])) throw new Error(`Invalid story ${key}`);
    }
    if (!Array.isArray(request.highlights) || request.highlights.length > 32) throw new Error('Invalid highlights');
    const highlights = request.highlights.map(box => {
      if (!box || !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(box[key])) ||
          box.x < 0 || box.y < 0 || box.width < 1 || box.height < 1 ||
          box.x + box.width > bounds.width || box.y + box.height > bounds.height ||
          typeof box.label !== 'string' || !box.label.trim() || box.label.length > 1000 ||
          /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(box.label)) throw new Error('Highlight outside raw image bounds or invalid label');
      return { x: box.x, y: box.y, width: box.width, height: box.height, label: box.label };
    });
    const story = { sourceReceipt: request.screenshotReceipt, sourceSha256: bounds.sha256,
      title: request.title, actionText: request.actionText, expected: request.expected, observed: request.observed,
      highlights, imageBounds: { width: bounds.width, height: bounds.height } };
    const metadataPath = path.join(diag.dir, 'story.json');
    fs.writeFileSync(metadataPath, json(story), { flag: 'wx' });
    const output = path.join(diag.dir, 'annotated.png');
    const rendered = await runScript(diag, 'Annotate-Screenshot.ps1', ['-MetadataPath', metadataPath, '-SourcePath', source, '-OutputPath', output]);
    if (sha256(fs.readFileSync(source)) !== bounds.sha256) throw new Error('Raw screenshot changed during annotation');
    const annotated = pngBounds(output);
    if (annotated.width <= bounds.width || annotated.height < bounds.height ||
        rendered.width !== annotated.width || rendered.height !== annotated.height) throw new Error('Invalid annotated output bounds');
    return response(request, { screenshotReceipt: request.screenshotReceipt, ...story, annotatedBounds: {
      width: annotated.width, height: annotated.height,
    } }, 'Annotated screenshot; raw screenshot preserved', [{ name: 'annotated.png' }]);
  }

  return {
    start: request => serial(() => start(request)),
    stop: request => serial(() => stop(request)),
    annotate: request => serial(() => annotate(request)),
    // Never replace a primary operation error in the caller's finally block.
    // Cleanup is not evidence; only a successful explicit stop publishes a video.
    close: () => serial(async () => {
      closed = true;
      if (!active) return;
      clearTimeout(active.timer);
      active.stopping = true;
      await cleanup(active.run).catch(() => {});
    }),
  };
}
