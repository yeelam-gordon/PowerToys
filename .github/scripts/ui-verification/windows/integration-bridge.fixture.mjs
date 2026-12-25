// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridge } from './bridge.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let active;
function mediaDirectory(request) {
  const dir = path.join(config.outputRoot, request.receiptId);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify(request));
  fs.writeFileSync(path.join(dir, 'command.json'), JSON.stringify({ state: 'completed', exitCode: 0 }));
  fs.writeFileSync(path.join(dir, 'stdout.log'), 'Mocked media boundary');
  fs.writeFileSync(path.join(dir, 'stderr.log'), '');
  return dir;
}
const media = {
  async start(request) {
    mediaDirectory(request);
    active = { startReceiptId: request.receiptId, appPid: request.appPid };
    return { receiptId: request.receiptId, exitCode: 0, data: { appPid: request.appPid }, artifacts: [] };
  },
  async stop(request) {
    const dir = mediaDirectory(request);
    const box = type => {
      const bytes = Buffer.alloc(16);
      bytes.writeUInt32BE(16); bytes.write(type, 4);
      return bytes;
    };
    fs.writeFileSync(path.join(dir, 'recording.mp4'), Buffer.concat(['ftyp', 'mdat', 'moov'].map(box)));
    const data = { ...active, frames: 40, width: 1280, height: 900, elapsedMs: 5000, codec: 'h264' };
    active = undefined;
    return { receiptId: request.receiptId, exitCode: 0, data, artifacts: [{ name: 'recording.mp4' }] };
  },
  async annotate(request) {
    const dir = mediaDirectory(request);
    const raw = fs.readFileSync(path.join(config.outputRoot, request.screenshotReceipt, 'screenshot.png'));
    fs.writeFileSync(path.join(dir, 'annotated.png'), raw);
    const data = { ...request, sourceSha256: crypto.createHash('sha256').update(raw).digest('hex') };
    fs.writeFileSync(path.join(dir, 'story.json'), JSON.stringify(data));
    return { receiptId: request.receiptId, exitCode: 0, data, artifacts: [{ name: 'annotated.png' }] };
  },
  async close() {},
};
startBridge(process.argv[2], request => new Promise((resolve, reject) => {
  const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(root, 'integration-local.fixture.ps1'), '-ConfigPath', process.argv[2],
    '-RequestBase64', Buffer.from(JSON.stringify(request)).toString('base64'),
    '-FixtureRoot', process.argv[3], '-Mode', process.argv[4]], { windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', code => {
    if (code) reject(new Error(stderr));
    else { try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`Invalid transport output: ${stdout}\n${stderr}`)); } }
  });
}), media);
