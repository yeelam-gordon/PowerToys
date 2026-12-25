// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateGate, validateAction, assertReady, validateResult } from './contracts.mjs';
import { candidateEnvironment } from './process-environment.mjs';
import { createMediaSession } from './media.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
// Import-only seam for the composition harness; CLI/configuration cannot select transport code.
export function startBridge(configPath, transport, mediaTransport) {
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const gate = validateGate(JSON.parse(fs.readFileSync(config.gatePath, 'utf8')));
const receipts = [];
let submitted = false;
let calls = 0;
const started = Date.now();
// The bridge must never inherit model/GitHub credentials, even when invoked outside the CLI.
for (const name of Object.keys(process.env)) {
  if (/TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|PRIVATE_KEY|AUTHORIZATION/i.test(name)) delete process.env[name];
}
const cleanEnv = candidateEnvironment();
cleanEnv.WINAPP_UI_WORKFLOW_ID = config.workflowId;
const media = mediaTransport ?? createMediaSession(config, cleanEnv);
function killTree(child) {
  if (child.pid) spawnSync(path.join(cleanEnv.SystemRoot, 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'], { env: cleanEnv, shell: false, windowsHide: true, stdio: 'ignore' });
}
function publicReceipt(receipt) {
  if (!['read_source', 'powershell'].includes(receipt.request.action)) return receipt;
  const safe = structuredClone(receipt);
  delete safe.request.script;
  delete safe.output;
  return safe;
}

function execute(request) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
      path.join(root, 'Invoke-LocalOperation.ps1'), '-ConfigPath', configPath,
      '-RequestBase64', Buffer.from(JSON.stringify(request)).toString('base64')], {
      shell: false, windowsHide: true, env: cleanEnv,
    });
    let stdout = '', stderr = '', bytes = 0;
    const timeout = ['essentials', 'build'].includes(request.action) ? 2_700_000 : request.action === 'test' ? 600_000 : 180_000;
    const transportPath = path.join(config.outputRoot, request.receiptId, 'transport.json');
    const transportStarted = new Date();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeout);
    const collect = (chunk, error) => {
      bytes += chunk.length;
      if (bytes > 2_000_000) { killTree(child); reject(new Error('Operation output limit')); }
      else if (error) stderr += chunk; else stdout += chunk;
    };
    child.stdout.on('data', c => collect(c, false));
    child.stderr.on('data', c => collect(c, true));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        fs.writeFileSync(transportPath, JSON.stringify({ receiptId: request.receiptId,
          startedAt: transportStarted.toISOString(), endedAt: new Date().toISOString(),
          durationMs: Date.now() - transportStarted.getTime(), exitCode: code, timedOut,
          stderr: stderr.slice(0, 4000) }));
      } catch (error) { reject(new Error(`Transport diagnostic write failed: ${error.message}`)); return; }
      if (timedOut) reject(new Error('Local transport timed out'));
      else if (code !== 0) reject(new Error(`Local transport failed (${code}): ${stderr.slice(0, 4000)}`));
      else { try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid local transport JSON')); } }
    });
  });
}

async function operation(input) {
  if (submitted) throw new Error('Result already sealed');
  if (++calls > 160 || Date.now() - started > 85 * 60_000) throw new Error('Worker budget exhausted');
  const request = validateAction(input, gate);
  assertReady(request, receipts, gate, config.sourceRoot);
  if (request.action === 'scope') return gate;
  if (request.action === 'reference') {
    const base = path.join(config.trustedRoot, '.github', 'skills', 'powertoys-verification');
    const filename = path.join(base, request.path);
    // TrustedRoot is immutable and controller-checked for reparse points before startup.
    const text = fs.readFileSync(filename, 'utf8');
    const receipt = { id: crypto.randomUUID(), request, exitCode: 0,
      data: { sha256: crypto.createHash('sha256').update(text).digest('hex') } };
    receipts.push(receipt);
    fs.appendFileSync(path.join(config.outputRoot, 'receipts.jsonl'), JSON.stringify(receipt) + '\n');
    return { ...receipt, text: text.slice(0, 100000) };
  }
  if (request.action === 'submit') {
    const result = validateResult(gate, receipts, request.result, config.sourceRoot);
    fs.writeFileSync(path.join(config.outputRoot, 'agent-result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
    submitted = true;
    return { sealed: true, status: 'PASS' };
  }
  if (request.action === 'report') {
    if (request.result.findings.some(f => f.receipts.some(id => !receipts.some(r => r.id === id)))) {
      throw new Error('Finding references unknown evidence receipt');
    }
    fs.writeFileSync(path.join(config.outputRoot, 'agent-findings.json'), JSON.stringify(request.result, null, 2));
    return { reported: true, status: request.result.status };
  }
  const id = crypto.randomUUID();
  const receipt = { id, startedAt: new Date().toISOString(), request };
  fs.appendFileSync(path.join(config.outputRoot, 'commands.jsonl'), JSON.stringify({ event: 'start', ...publicReceipt(receipt) }) + '\n');
  try {
    const operation = { ...request, receiptId: id };
    if (request.action === 'annotate') {
      const source = receipts.find(r => r.id === request.screenshotReceipt).artifacts.find(a => a.name === 'screenshot.png');
      const bytes = fs.readFileSync(path.join(config.outputRoot, request.screenshotReceipt, 'screenshot.png'));
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== source.sha256) throw new Error('Raw screenshot changed before annotation');
    }
    const response = await (request.action === 'record_start' ? media.start(operation) :
      request.action === 'record_stop' ? media.stop(operation) :
        request.action === 'annotate' ? media.annotate(operation) : (transport ?? execute)(operation));
    if (response.receiptId !== id) throw new Error('Rejected stale response identity');
    if (!Number.isInteger(response.exitCode)) throw new Error('Missing exit code');
    receipt.exitCode = response.exitCode;
    receipt.data = response.data;
    receipt.command = response.command;
    receipt.collectionErrors = response.collectionErrors ?? [];
    receipt.output = String(response.output ?? '').slice(0, 64000);
    receipt.artifacts = response.artifacts ?? [];
    for (const artifact of receipt.artifacts) {
      const expectedName = request.action === 'record_stop' ? 'recording.mp4' : request.action === 'annotate' ? 'annotated.png' : 'screenshot.png';
      if (artifact.name !== expectedName) throw new Error('Unexpected artifact name');
      const filename = path.join(config.outputRoot, id, path.basename(artifact.name));
      const info = fs.lstatSync(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Artifact is not a regular single-link file');
      if (info.size > (artifact.name === 'recording.mp4' ? 128_000_000 : 25_000_000)) throw new Error('Artifact exceeds evidence limit');
      const contents = fs.readFileSync(filename);
      if (artifact.name.endsWith('.png')) {
        if (!contents.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('Screenshot is not PNG');
      } else {
        const boxes = new Set();
        let offset = 0;
        while (offset + 8 <= contents.length) {
          let size = contents.readUInt32BE(offset);
          const type = contents.toString('ascii', offset + 4, offset + 8);
          if (size === 1) {
            if (offset + 16 > contents.length) throw new Error('Truncated MP4 header');
            size = Number(contents.readBigUInt64BE(offset + 8));
          } else if (size === 0) size = contents.length - offset;
          if (!Number.isSafeInteger(size) || size < 8 || size > contents.length - offset) throw new Error('Invalid MP4 box');
          boxes.add(type); offset += size;
        }
        if (offset !== contents.length || !['ftyp', 'moov', 'mdat'].every(type => boxes.has(type))) throw new Error('Video is not a finalized MP4');
      }
      artifact.bytes = contents.length;
      artifact.sha256 = crypto.createHash('sha256').update(contents).digest('hex');
    }
  } catch (error) {
    receipt.exitCode = -1;
    receipt.output = error.message;
  }
  receipt.endedAt = new Date().toISOString();
  receipts.push(receipt);
  fs.appendFileSync(path.join(config.outputRoot, 'receipts.jsonl'), JSON.stringify(publicReceipt(receipt)) + '\n');
  return receipt;
}

const tool = {
  name: 'operation',
  description: 'Bounded operations on this ephemeral Windows runner. Scope/references; essentials FIRST; build scoped projects/tests; launch exact candidate executable; record_start(target,appPid) maximizes/foregrounds and waits for first real frame BEFORE interactions; ui uses -a ready PID, screenshots returned as images; record_stop finalizes actual MP4 AFTER checks/cleanup; annotate creates a separate numbered/captioned story PNG from a raw screenshot receipt (preserves original). report records explicit failures/improvements, never PASS. submit requires video, story, raw image and assertions per claim. powershell helpers do not count as UI/build/test evidence. Same-user execution is NOT a security boundary.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { enum: ['scope', 'reference', 'read_source', 'essentials', 'build', 'test', 'launch', 'ui', 'record_start', 'record_stop', 'annotate', 'powershell', 'report', 'submit'] },
      target: { type: 'string', enum: gate.targets.map(target => target.name),
        description: 'Required exact scoped target for build, test, launch, ui, record_start, record_stop, annotate and powershell.' },
      path: { type: 'string' }, project: { type: 'string' },
      assembly: { type: 'string' }, executable: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } }, script: { type: 'string' },
      result: { type: 'object' },
      appPid: { type: 'integer', minimum: 1 },
      screenshotReceipt: { type: 'string' }, title: { type: 'string' }, actionText: { type: 'string' },
      expected: { type: 'string' }, observed: { type: 'string' },
      highlights: { type: 'array', minItems: 1, maxItems: 8, items: {
        type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height', 'label'],
        properties: { x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 },
          width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 }, label: { type: 'string' } },
      } },
    },
  },
};
let queue = Promise.resolve();
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  queue = queue.then(async () => {
    let message;
    try {
      if (line.length > 100000) throw new Error('MCP request too large');
      message = JSON.parse(line);
      if (message.id === undefined) return;
      let result;
      if (message.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'windows_ui', version: '1.0.0' } };
      else if (message.method === 'ping') result = {};
      else if (message.method === 'tools/list') result = { tools: [tool] };
      else if (message.method === 'tools/call' && message.params?.name === 'operation') {
        try {
          const receipt = await operation(message.params.arguments);
          result = { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
          for (const artifact of receipt.artifacts ?? []) {
            if (artifact.name.endsWith('.png')) {
              result.content.push({ type: 'image', mimeType: 'image/png',
                data: fs.readFileSync(path.join(config.outputRoot, receipt.id, artifact.name)).toString('base64') });
            }
          }
        } catch (error) {
          const action = message.params.arguments?.action;
          fs.appendFileSync(path.join(config.outputRoot, 'operation-errors.jsonl'), JSON.stringify({
            at: new Date().toISOString(),
            action: ['scope', 'reference', 'read_source', 'essentials', 'build', 'test', 'launch', 'ui', 'record_start', 'record_stop', 'annotate', 'powershell', 'report', 'submit'].includes(action) ? action : 'invalid',
            error: error.message.slice(0, 2000),
          }) + '\n');
          result = { isError: true, content: [{ type: 'text', text: error.message }] };
        }
      } else throw new Error('Unsupported MCP method');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: error.message } }) + '\n');
    }
  });
});
lines.on('close', () => { queue.then(() => media.close()).catch(error => {
  fs.appendFileSync(path.join(config.outputRoot, 'operation-errors.jsonl'), JSON.stringify({
    at: new Date().toISOString(), action: 'record_stop', error: `Recorder cleanup: ${error.message}`.slice(0, 2000),
  }) + '\n');
  process.exitCode = 1;
}); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startBridge(process.argv[2]);
