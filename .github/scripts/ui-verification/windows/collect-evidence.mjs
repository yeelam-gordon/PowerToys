// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
// Stage ONLY named diagnostics. Never recursively upload the agent work/session directory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const rootFiles = ['worker-result.json', 'agent-result.json', 'commands.jsonl', 'receipts.jsonl', 'operation-errors.jsonl',
  'desktop-health.json', 'setup.json', 'setup-attempt.json', 'vs-setup.stdout.log',
  'vs-setup.stderr.log', 'worker-failure.json', 'agent-findings.json'];
const operationFiles = ['command.json', 'transport.json', 'stdout.log', 'stderr.log', 'tests.trx',
  'screenshot.png', 'annotated.png', 'story.json', 'recording.mp4', 'capture-window.json',
  'build-errors.0.log', 'build-errors.1.log', 'build-errors.2.log'];
const diagnosticActions = new Set(['ui', 'build', 'essentials', 'test', 'record_start', 'record_stop', 'annotate']);

export function collectEvidence(source, destination) {
  source = path.resolve(source);
  destination = path.resolve(destination);
  if (source === destination || destination.startsWith(source + path.sep) || source.startsWith(destination + path.sep)) {
    throw new Error('Evidence staging must be separate from the work directory');
  }
  // Fail closed on reuse; no stale files can enter this upload.
  fs.mkdirSync(destination);
  const manifest = { version: 1, collectedAt: new Date().toISOString(), files: [], errors: [], interrupted: [] };
  let total = 0;
  function regular(filename) {
    const info = fs.lstatSync(filename);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error('Not a single-link regular file');
    return info;
  }
  function stage(relative, transform) {
    const input = path.join(source, relative);
    if (!fs.existsSync(input)) return;
    try {
      const info = regular(input);
      if (info.size > (relative.endsWith('recording.mp4') ? 128_000_000 : 25_000_000) || total + info.size > 256_000_000) throw new Error('Evidence size budget exceeded');
      let contents = fs.readFileSync(input);
      if (transform) contents = Buffer.from(transform(contents.toString('utf8')));
      if (relative.endsWith('.png') && !contents.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        throw new Error('Screenshot is not PNG');
      }
      const output = path.join(destination, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, contents, { flag: 'wx' });
      total += contents.length;
      manifest.files.push({ path: relative.replaceAll(path.sep, '/'), bytes: contents.length,
        sha256: crypto.createHash('sha256').update(contents).digest('hex') });
    } catch (error) { manifest.errors.push({ path: relative, error: error.message }); }
  }
  try {
    if (fs.existsSync(source)) {
      if (fs.lstatSync(source).isSymbolicLink() || !fs.statSync(source).isDirectory()) throw new Error('Invalid evidence root');
      for (const name of rootFiles) stage(name);
      for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        if (!uuid.test(entry.name)) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          manifest.errors.push({ path: entry.name, error: 'Invalid operation directory' }); continue;
        }
        const directory = path.join(source, entry.name);
        // Request bytes/scripts/source are never staged. Read only the action discriminator.
        try {
          const requestFile = path.join(directory, 'request.json');
          if (regular(requestFile).size > 100000) throw new Error('Request exceeds budget');
          const request = JSON.parse(fs.readFileSync(requestFile, 'utf8').replace(/^\uFEFF/, ''));
          if (!diagnosticActions.has(request.action)) continue;
          for (const required of request.action === 'record_stop' ? ['recording.mp4'] : ['command.json', 'stdout.log', 'stderr.log']) {
            if (!fs.existsSync(path.join(directory, required))) {
              manifest.errors.push({ path: `${entry.name}/${required}`, error: 'Expected command diagnostic missing' });
            }
          }
          for (const name of operationFiles) {
            stage(path.join(entry.name, name), name === 'command.json' ? text => {
              const command = JSON.parse(text);
              if (command.state === 'running') {
                // Never invent an exit code after a process tree or job was killed.
                command.state = 'interrupted';
                command.collectionObservedAt = manifest.collectedAt;
                manifest.interrupted.push(entry.name);
              }
              return JSON.stringify(command, null, 2);
            } : undefined);
          }
        } catch (error) { manifest.errors.push({ path: entry.name, error: error.message }); }
      }
    } else {
      manifest.errors.push({ path: '.', error: 'Worker evidence directory missing (worker may not have started)' });
    }
  } catch (error) { manifest.errors.push({ path: '.', error: error.message }); }
  fs.writeFileSync(path.join(destination, 'collection.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = collectEvidence(process.argv[2], process.argv[3]);
  console.log(`Staged ${manifest.files.length} files; ${manifest.errors.length} collection errors; ${manifest.interrupted.length} interrupted commands`);
  if (manifest.errors.length) process.exitCode = 1;
}
