// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import fs from 'node:fs';
import path from 'node:path';

export function copilotLaunch(filename) {
  if (/\.exe$/i.test(filename)) return { command: filename, args: [] };
  if (!/\.cmd$/i.test(filename) || path.basename(filename).toLowerCase() !== 'copilot.cmd') throw new Error('Expected native copilot.exe or official npm copilot.cmd');
  // Never run a command shell or parse/execute the shim. Resolve the trusted installed npm manifest.
  const packageRoot = path.resolve(path.dirname(filename), '..', '@github', 'copilot');
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  if (manifest.name !== '@github/copilot') throw new Error('Not the official Copilot npm package');
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.copilot;
  if (typeof bin !== 'string') throw new Error('Official Copilot package has no copilot bin');
  const entry = fs.realpathSync(path.resolve(packageRoot, bin));
  if (!entry.toLowerCase().startsWith((fs.realpathSync(packageRoot) + path.sep).toLowerCase())) throw new Error('Copilot bin escapes its package');
  if (/\.exe$/i.test(entry)) return { command: entry, args: [], version: manifest.version };
  if (!/\.(mjs|cjs|js)$/i.test(entry)) throw new Error('Unsupported official Copilot npm entry');
  return { command: process.execPath, args: [entry], version: manifest.version };
}
