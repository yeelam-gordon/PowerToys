// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
'use strict';

// Trusted, report-only Linux entry point. Downloaded evidence is data, never code.
// No PR-body API, subprocesses, candidate paths, or candidate credentials belong here.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const LIMITS = Object.freeze({ file: 25_000_000, video: 128_000_000, total: 256_000_000, text: 2_000_000,
  files: 4096, rows: 2000, targets: 20, items: 40, findings: 80, body: 58_000, journal: 16_000 });
const UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const VERDICTS = Object.freeze(['PASS', 'NEEDS_IMPROVEMENT', 'BLOCKED', 'FAIL']);
const REPORTER_LOGIN = 'github-actions[bot]';
const ROOT_FILES = new Set(['worker-result.json', 'agent-findings.json', 'receipts.jsonl',
  'worker-failure.json', 'operation-errors.jsonl', 'agent-result.json', 'commands.jsonl',
  'desktop-health.json', 'setup.json', 'setup-attempt.json', 'vs-setup.stdout.log', 'vs-setup.stderr.log']);
const OP_FILES = 'recording.mp4|annotated.png|screenshot.png|story.json|capture-window.json|command.json|transport.json|' +
  'stdout.log|stderr.log|tests.trx|build-errors\\.[0-2]\\.log';
const STAGED = new RegExp(`^(?:${UUID})/(?:${OP_FILES})$`);
const MEDIA = new RegExp(`^(?:${UUID})/(?:recording.mp4|annotated.png|screenshot.png)$`);
const positive = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function demand(condition, message) { if (!condition) throw new Error(message); }
function list(value, max = LIMITS.rows) {
  demand(Array.isArray(value) && value.length <= max, 'Invalid or oversized evidence array');
  return value;
}
// Keep these byte budgets aligned with windows/collect-evidence.mjs. Staging
// and hashing permit full diagnostic logs; JSON/JSONL parsing has its own cap.
function fileLimit(relative) {
  return relative.endsWith('/recording.mp4') ? LIMITS.video : LIMITS.file;
}

function artifactURL(value, repository, runId) {
  const u = new URL(value);
  demand(u.origin === 'https://github.com' && !u.username && !u.password && !u.search && !u.hash &&
    new RegExp(`^/${repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/actions/runs/${runId}(?:/artifacts/[1-9]\\d*)?$`).test(u.pathname),
  'Artifact URL must identify this repository and run on GitHub');
  return u.href;
}

function parseConfig(env) {
  demand(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY || '') &&
    !env.GITHUB_REPOSITORY.split('/').some(s => s === '.' || s === '..'), 'Invalid repository');
  for (const name of ['UI_PR', 'UI_RUN_ID']) demand(positive(env[name]), `Invalid ${name}`);
  demand(SHA.test(env.UI_HEAD || ''), 'Invalid UI_HEAD');
  for (const name of ['UI_WINDOWS_RESULT', 'UI_ATTEST_RESULT']) {
    demand(['success', 'failure', 'cancelled', 'skipped'].includes(env[name]), `Invalid ${name}`);
  }
  demand(nonempty(env.UI_EVIDENCE_DIRECTORY), 'Missing evidence directory');
  return Object.freeze({ repository: env.GITHUB_REPOSITORY, pr: Number(env.UI_PR), head: env.UI_HEAD,
    runId: Number(env.UI_RUN_ID), evidenceDirectory: path.resolve(env.UI_EVIDENCE_DIRECTORY),
    artifactURL: artifactURL(env.UI_ARTIFACT_URL, env.GITHUB_REPOSITORY, env.UI_RUN_ID),
    windowsResult: env.UI_WINDOWS_RESULT, attestResult: env.UI_ATTEST_RESULT });
}

// Markup, mentions, URL autolinks, line breaks and local machine paths are not
// allowed through the untrusted-text channel. Only our own links are Markdown.
function text(value, max = 420) {
  const s = typeof value === 'string' || typeof value === 'number' ? String(value) : '(unavailable)';
  const encoded = s.slice(0, max).replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|tmp|Users|mnt|runner)\/)\S*/g, '[local path omitted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/@/g, '＠').replace(/:/g, '：')
    .replace(/[&<>"'\\`!*_[\](){}|#~+\-.$=]/g, c => `&#${c.charCodeAt(0)};`);
  // Bound rendered markup too, without splitting an entity. This keeps space
  // reserved for every selected target's media, even with punctuation fuzz.
  return encoded.length <= max ? encoded : encoded.slice(0, max - 1).replace(/&[^;]*$/, '') + '…';
}

// Plain, bounded single-line diagnostics for the CLI. Never log credentials,
// request/response bodies, stacks, local machine paths, or workflow commands.
function safeErrorMessage(error, secrets = []) {
  let message = typeof error?.message === 'string' ? error.message : 'Unknown reporter error';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length) message = message.split(secret).join('[REDACTED]');
  }
  return message.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[REDACTED]')
    .replace(/\b(?:Bearer|token)\s+\S+/gi, 'credential [REDACTED]')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[credentials omitted]@')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|tmp|Users|mnt|runner)\/)\S*/g, '[local path omitted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .slice(0, 600);
}

function sourcePath(value) {
  if (typeof value !== 'string' || value.length > 240) return null;
  const p = value.replaceAll('\\', '/');
  if (!/^[\w .@()+/-]+$/.test(p) || p.startsWith('/') ||
      p.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) return null;
  return p;
}

function noLinks(filename, directory = false) {
  const resolved = path.resolve(filename);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    demand(!stat.isSymbolicLink(), 'Symlink in evidence or state path');
    if (current !== resolved || directory) demand(stat.isDirectory(), 'Expected real directory');
  }
  const stat = fs.lstatSync(resolved);
  if (!directory) demand(stat.isFile() && stat.nlink === 1, 'Expected single-link regular file');
  return stat;
}

function readBounded(filename, max) {
  const stat = noLinks(filename);
  demand(stat.size <= max, 'Evidence file size limit exceeded');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    demand(opened.isFile() && opened.nlink === 1 && opened.size <= max &&
      opened.ino === stat.ino && opened.dev === stat.dev, 'Evidence file changed during open');
    const bytes = Buffer.alloc(Math.min(max + 1, opened.size + 1));
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    demand(count === opened.size && count <= max, 'Evidence file changed during read');
    return bytes.subarray(0, count);
  } finally { fs.closeSync(fd); }
}

function json(bytes) { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }

// Invalid/missing downloads become explicit BLOCKED diagnostics, not a dropped
// report. No recursive traversal or executable input.
function loadEvidence(directory) {
  const result = { files: new Map(), issues: [] };
  try {
    noLinks(directory, true);
    const manifestBytes = readBounded(path.join(directory, 'collection.json'), LIMITS.text);
    result.files.set('collection.json', manifestBytes);
    const manifest = json(manifestBytes);
    // The collector's aggregate excludes collection.json itself; that manifest
    // is independently bounded above to LIMITS.text.
    let total = 0;
    const seen = new Set();
    for (const row of list(manifest.files, LIMITS.files)) {
      demand(object(row) && (ROOT_FILES.has(row.path) || STAGED.test(row.path)) &&
        !seen.has(row.path) && Number.isSafeInteger(row.bytes) && row.bytes >= 0 &&
        row.bytes <= fileLimit(row.path) && HASH.test(row.sha256), 'Invalid collection file entry');
      seen.add(row.path);
      total += row.bytes;
      demand(total <= LIMITS.total, 'Total evidence size limit exceeded');
      try {
        const bytes = readBounded(path.join(directory, ...row.path.split('/')), fileLimit(row.path));
        demand(bytes.length === row.bytes && digest(bytes) === row.sha256, 'Manifest size/hash mismatch');
        result.files.set(row.path, bytes);
      } catch {
        result.issues.push(`Unavailable or invalid manifest file: ${row.path}`);
      }
    }
  } catch {
    result.issues.push('Collection missing, malformed, oversized, or unsafe; evidence cannot pass.');
  }
  // Preserve the original failure separately if collection itself failed.
  if (!result.files.has('worker-failure.json')) {
    try { result.files.set('worker-failure.json', readBounded(path.join(directory, 'worker-failure.json'), LIMITS.text)); }
    catch { /* Optional, not a success signal. */ }
  }
  return result;
}

function marker(config) { return `<!-- ui-verification:run=${config.runId};head=${config.head} -->`; }
function evidenceMarker(key) { return `<!-- ui-verification:evidence=${key} -->`; }
function combinedVerdict(...verdicts) {
  demand(verdicts.every(value => VERDICTS.includes(value)), 'Missing or invalid reporter verdict');
  return VERDICTS[Math.max(...verdicts.map(value => VERDICTS.indexOf(value)))];
}

// Pure validation over bounded Buffers. This independently checks the media
// chain; successful final attestation remains necessary, not model prose.
function validateEvidence(config, evidence, identity) {
  const diagnostics = [...evidence.issues];
  const notes = [];
  const claims = [];
  const findings = [];
  const media = new Map();
  let receipts = [];
  let agent;
  function parse(name, required = false, lines = false) {
    const bytes = evidence.files.get(name);
    if (!bytes) {
      if (required) diagnostics.push(`Missing ${name}.`);
      return null;
    }
    if (bytes.length > LIMITS.text) {
      diagnostics.push(`JSON/JSONL parsing limit (${LIMITS.text} bytes) exceeded for ${name}.`);
      return null;
    }
    try {
      if (!lines) return json(bytes);
      const rows = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(s => s.trim());
      demand(rows.length <= LIMITS.rows, 'Too many receipt rows');
      return rows.map(row => JSON.parse(row));
    } catch { diagnostics.push(`Malformed or oversized ${name}.`); return null; }
  }
  const sameIdentity = value => object(value) && value.head === config.head &&
    value.base === identity.base && value.pr === config.pr;
  if (config.windowsResult !== 'success') diagnostics.push(`Windows stage ${config.windowsResult}; feature testing did not complete successfully.`);
  if (config.attestResult !== 'success') diagnostics.push(`Final attestation stage ${config.attestResult}; validated final evidence is unavailable.`);
  const manifest = parse('collection.json', true);
  const verified = new Map();
  try {
    demand(object(manifest), 'Missing collection');
    let total = 0;
    for (const row of list(manifest.files, LIMITS.files)) {
      demand(object(row) && (ROOT_FILES.has(row.path) || STAGED.test(row.path)) &&
        !verified.has(row.path) && HASH.test(row.sha256) && Number.isSafeInteger(row.bytes) &&
        row.bytes >= 0 && row.bytes <= fileLimit(row.path), 'Invalid manifest entry');
      total += row.bytes;
      demand(total <= LIMITS.total, 'Total evidence size limit exceeded');
      const bytes = evidence.files.get(row.path);
      demand(bytes && bytes.length === row.bytes && digest(bytes) === row.sha256, 'Invalid manifest bytes/hash');
      verified.set(row.path, row);
    }
    for (const field of ['errors', 'interrupted']) {
      for (const row of list(manifest[field])) {
        diagnostics.push(`Collection ${field}: ${typeof row === 'string' ? row : row?.error || row?.path || 'unspecified problem'}`);
      }
    }
  } catch { diagnostics.push('Collection integrity validation failed.'); }
  const worker = parse('worker-result.json', true);
  receipts = parse('receipts.jsonl', true, true) || [];
  const byId = new Map();
  for (const receipt of receipts) {
    if (!object(receipt) || !nonempty(receipt.id) || receipt.id.length > 100 || byId.has(receipt.id) ||
        !object(receipt.request) || !nonempty(receipt.request.action) || !Number.isInteger(receipt.exitCode)) {
      diagnostics.push('Malformed, duplicate, or unfinished operation receipt.'); continue;
    }
    byId.set(receipt.id, receipt);
    if (receipt.exitCode !== 0) diagnostics.push(`Operation ${receipt.request.action} (${receipt.id}) exited ${receipt.exitCode}. This is a run blocker, not by itself a product defect.`);
    if (receipt.collectionErrors?.length) diagnostics.push(`Operation ${receipt.id} had diagnostic collection errors.`);
  }
  if (!receipts.length) diagnostics.push('No operation receipts; missing evidence is never PASS.');
  for (const name of ['worker-result.json', 'receipts.jsonl']) {
    if (!verified.has(name)) diagnostics.push(`Required evidence not manifest-verified: ${name}.`);
  }
  function artifact(receipt, name) {
    demand(receipt?.exitCode === 0 && new RegExp(`^${UUID}$`).test(receipt.id), 'Invalid media receipt');
    const relative = `${receipt.id}/${name}`;
    const row = verified.get(relative);
    const bytes = evidence.files.get(relative);
    const declared = list(receipt.artifacts || []).find(a => a.name === name);
    demand(row && bytes && declared?.sha256 === row.sha256 && declared?.bytes === row.bytes, 'Missing/hash-mismatched receipt artifact');
    if (name.endsWith('.png')) {
      demand(bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'Invalid PNG');
    } else {
      demand(bytes.length > 32 && bytes.toString('ascii', 4, 8) === 'ftyp', 'Invalid MP4');
    }
    return { path: relative, sha256: row.sha256, bytes, type: name.endsWith('.png') ? 'image/png' : 'video/mp4',
      kind: name === 'annotated.png' ? 'annotated' : name === 'recording.mp4' ? 'video' : 'original' };
  }
  try {
    demand(sameIdentity(worker) && worker.status === 'PASS', 'Worker identity or PASS verdict absent');
    const targets = list(worker.targets, LIMITS.targets);
    demand(targets.length > 0 && new Set(targets.map(t => t.name)).size === targets.length, 'Missing/duplicate targets');
    for (const target of targets) {
      demand(nonempty(target.name) && target.status === 'PASS', 'Target did not pass');
      const items = list(target.items, LIMITS.items);
      demand(items.length > 0, 'No tested claims');
      for (const item of items) {
        demand(object(item) && [item.claim, item.expected, item.observed].every(nonempty), 'Missing tested claim fields');
        const paths = list(item.directPaths, 100).map(sourcePath);
        demand(paths.length && paths.every(Boolean), 'Invalid direct source path');
        const linked = list(item.receipts, 100).map(id => byId.get(id));
        demand(linked.length && linked.every(r => r?.request.target === target.name && r.exitCode === 0), 'Unresolved or failed claim receipts');
        claims.push({ target: target.name, claim: item.claim, expected: item.expected, observed: item.observed, paths });
        const matchingAssertions = linked.filter(r => r.request.action === 'ui' &&
          Array.isArray(r.request.args) && ['wait-for', 'get-property', 'get-value'].includes(r.request.args[0]) &&
          (typeof r.output === 'string' && r.output.includes(item.expected) ||
            r.request.args[0] === 'wait-for' && r.request.args.includes('--value') &&
            r.request.args[r.request.args.indexOf('--value') + 1] === item.expected));
        demand(matchingAssertions.length > 0, 'Missing observed UI assertion');
        const annotated = linked.find(r => r.request.action === 'annotate');
        const story = parse(`${annotated?.id}/story.json`);
        demand(story && verified.has(`${annotated?.id}/story.json`) &&
          story.title === item.claim && story.expected === item.expected && story.observed === item.observed &&
          nonempty(story.actionText) && list(story.highlights, 8).length > 0, 'Missing matching annotation story');
        const rawId = story.sourceReceipt ?? story.screenshotReceipt;
        const raw = linked.find(r => r.id === rawId && r.request.action === 'ui' && r.request.args?.[0] === 'screenshot');
        const original = artifact(raw, 'screenshot.png');
        demand(story.sourceSha256 === original.sha256, 'Original screenshot does not match story');
        const picture = artifact(annotated, 'annotated.png');
        const videoReceipt = linked.find(r => r.request.action === 'record_stop');
        const video = artifact(videoReceipt, 'recording.mp4');
        const start = byId.get(videoReceipt.data?.startReceiptId);
        demand(start?.exitCode === 0 && start.request.action === 'record_start' &&
          start.request.target === target.name && start.data?.appPid === videoReceipt.data?.appPid &&
          Number.isSafeInteger(start.data?.appPid) && start.data.appPid > 0 &&
          videoReceipt.data?.frames > 0 && videoReceipt.data?.elapsedMs > 0 &&
          videoReceipt.data?.width > 0 && videoReceipt.data?.height > 0 && videoReceipt.data?.codec === 'h264',
        'Unfinalized or unbound feature recording');
        const between = r => receipts.indexOf(start) < receipts.indexOf(r) && receipts.indexOf(r) < receipts.indexOf(videoReceipt);
        const recorded = r => {
          const args = r?.request?.args;
          if (!Array.isArray(args)) return false;
          const index = args.indexOf('-a');
          return between(r) && index >= 0 && args.lastIndexOf('-a') === index &&
            Number(args[index + 1]) === start.data.appPid;
        };
        demand(recorded(raw) && matchingAssertions.some(recorded) && receipts.some(r => r.exitCode === 0 &&
          r.request?.target === target.name && r.request.action === 'ui' &&
          ['click', 'invoke', 'set-value', 'type', 'press-key', 'select', 'toggle', 'input', 'scroll', 'scroll-into-view', 'focus',
            'double-click', 'right-click', 'key', 'type-text'].includes(r.request.args?.[0]) && recorded(r)),
        'Video does not cover the tested interaction, assertion and screenshot');
        // The review presents one complete story per target; every claim is
        // still validated. Full-resolution originals and other steps stay in artifacts.
        if (![...media.values()].some(m => m.target === target.name)) {
          for (const m of [picture, video, original]) media.set(m.path, { ...m, target: target.name, story });
        }
      }
    }
  } catch (error) {
    diagnostics.push(`Feature evidence incomplete: ${error.message}.`);
  }
  const failure = parse('worker-failure.json');
  if (failure) {
    diagnostics.push(`Worker failure: ${text(failure.stage || failure.phase || 'unspecified stage')}; ${text(failure.message || failure.error || failure.reason || 'see downloaded diagnostics')}`);
  }
  const errors = parse('operation-errors.jsonl', false, true);
  // The bridge records rejected tool arguments BEFORE execution here. They are
  // recoverable attempts, not failed executed receipts. Final attestation and
  // actual receipt exit codes remain authoritative for run completion.
  if (errors?.length) for (const e of errors) {
    const action = safeErrorMessage({ message: e?.action || e?.stage || 'unspecified' });
    const reason = safeErrorMessage({ message: e?.message || e?.error || 'see downloaded input diagnostics' });
    notes.push(`Tool input rejected before execution: ${action}; ${reason}`);
  }
  agent = parse('agent-findings.json');
  if (agent) {
    try {
      demand(verified.has('agent-findings.json') && sameIdentity(agent) &&
        ['FAIL', 'BLOCKED', 'NEEDS_IMPROVEMENT'].includes(agent.status), 'Invalid findings identity/status');
      const rows = list(agent.findings, LIMITS.findings);
      demand(rows.length > 0, 'Empty findings report');
      for (const f of rows) {
        demand(object(f) && ['product', 'test', 'environment', 'improvement'].includes(f.category) &&
          ['error', 'warning', 'info'].includes(f.severity) &&
          [f.title, f.expected, f.observed, f.reproduction].every(nonempty) &&
          (f.path === undefined || sourcePath(f.path)) &&
          (f.line === undefined || positive(f.line)), 'Malformed finding');
        const ids = list(f.receipts, 100);
        demand(ids.every(id => typeof id === 'string' && id.length <= 100), 'Malformed finding receipt reference');
        const receiptBound = ids.length > 0 && ids.every(id => byId.has(id));
        findings.push({ ...f, path: f.path === undefined ? undefined : sourcePath(f.path), receipts: ids, receiptBound });
        if (!receiptBound && ['product', 'test'].includes(f.category) && f.severity === 'error') {
          diagnostics.push('Agent-reported failure has no matching operation receipts; product/test defect remains unverified.');
        }
        if (f.category === 'environment' && f.severity === 'error') {
          diagnostics.push('Agent reported an environment blocker; this is not a product defect.');
        }
      }
      if (agent.status === 'BLOCKED') diagnostics.push('Agent explicitly reported BLOCKED; see category-separated findings.');
    } catch { diagnostics.push('Agent findings invalid, unbound, empty, or missing actual receipt references.'); }
  }
  // Failure captures are DIAGNOSTICS, not an alternate PASS path. A worker can
  // legitimately report a product/test failure without ever producing PASS.
  // Only finding-linked, hash-verified captures of the same target/PID qualify.
  for (const finding of findings.filter(f => f.receiptBound && f.severity === 'error')) {
    const linked = finding.receipts.map(id => byId.get(id));
    const targets = new Set(linked.map(r => r?.request?.target).filter(nonempty));
    if (targets.size !== 1) continue;
    const target = [...targets][0];
    if (![...media.values()].some(m => m.target === target) &&
        new Set([...media.values()].map(m => m.target)).size >= LIMITS.targets) continue;
    const pid = receipt => {
      const args = receipt?.request?.args;
      if (!Array.isArray(args)) return null;
      const index = args.indexOf('-a');
      const value = Number(args[index + 1]);
      return index >= 0 && args.lastIndexOf('-a') === index && Number.isSafeInteger(value) && value > 0 ? value : null;
    };
    const screenshots = linked.filter(r => r?.request?.action === 'ui' && r.request.target === target &&
      r.request.args?.[0] === 'screenshot' && r.exitCode === 0);
    const context = { title: finding.title, actionText: 'Finding-linked diagnostic recording',
      expected: finding.expected, observed: finding.observed };
    let selected;
    const videos = linked.filter(r => r?.request?.action === 'record_stop' && r.request.target === target);
    for (const stop of videos) {
      try {
        const start = byId.get(stop.data?.startReceiptId);
        demand(start?.exitCode === 0 && start.request.action === 'record_start' && start.request.target === target &&
          Number.isSafeInteger(start.data?.appPid) && start.data.appPid > 0 && stop.data?.appPid === start.data.appPid &&
          stop.data.frames > 0 && stop.data.elapsedMs > 0 && stop.data.width > 0 && stop.data.height > 0 &&
          stop.data.codec === 'h264', 'Unbound diagnostic recording');
        const recorded = r => r?.request?.target === target && pid(r) === start.data.appPid &&
          receipts.indexOf(start) < receipts.indexOf(r) && receipts.indexOf(r) < receipts.indexOf(stop);
        demand(linked.some(r => r?.request?.action === 'ui' && r.request.args?.[0] !== 'screenshot' && recorded(r)),
          'Finding observation is outside diagnostic recording');
        const raw = screenshots.find(recorded);
        const original = artifact(raw, 'screenshot.png');
        const video = artifact(stop, 'recording.mp4');
        let annotated;
        let story = context;
        for (const receipt of linked.filter(r => r?.request?.action === 'annotate' && r.request.target === target)) {
          try {
            const name = `${receipt.id}/story.json`;
            const candidate = verified.has(name) ? parse(name) : null;
            demand(candidate && (candidate.sourceReceipt ?? candidate.screenshotReceipt) === raw.id &&
              candidate.sourceSha256 === original.sha256 && nonempty(candidate.title) && nonempty(candidate.actionText) &&
              candidate.expected === finding.expected && candidate.observed === finding.observed &&
              list(candidate.highlights, 8).length > 0, 'Unmatched diagnostic annotation');
            annotated = artifact(receipt, 'annotated.png');
            story = candidate;
            break;
          } catch { /* Optional annotation is never invented from prose. */ }
        }
        selected = [video, original, ...(annotated ? [annotated] : [])]
          .map(m => ({ ...m, target, diagnostic: true, story }));
        break;
      } catch { /* An unsafe/unfinalized clip is excluded, not called proof. */ }
    }
    if (!selected && !videos.length) {
      // A raw-only diagnostic may be useful without a completed video/story,
      // but still needs a real earlier launch/record-start PID and a linked UI
      // observation of that PID. It is labelled unannotated, never story proof.
      for (const raw of screenshots) {
        try {
          const appPid = pid(raw);
          const origin = receipts.find(r => r.exitCode === 0 && r.request?.target === target &&
            r.data?.appPid === appPid && Number.isSafeInteger(appPid) &&
            (r.request.action === 'record_start' || r.request.action === 'launch' && r.data.ready === true) &&
            receipts.indexOf(r) < receipts.indexOf(raw));
          demand(origin && linked.some(r => r?.request?.action === 'ui' && r.request.args?.[0] !== 'screenshot' &&
            r.request.target === target && pid(r) === appPid && receipts.indexOf(origin) < receipts.indexOf(r)),
          'Unbound raw diagnostic screenshot');
          selected = [{ ...artifact(raw, 'screenshot.png'), target, diagnostic: true, story: context }];
          break;
        } catch { /* No safe raw-only diagnostic available. */ }
      }
    }
    if (selected) {
      for (const [key, m] of media) if (m.target === target) media.delete(key);
      for (const m of selected) media.set(m.path, m);
    }
  }
  const productFailure = findings.some(f => ['product', 'test'].includes(f.category) && f.severity === 'error' && f.receiptBound);
  // Infrastructure alone cannot assert a product defect.
  const status = productFailure ? 'FAIL' : diagnostics.length ? 'BLOCKED' :
    findings.length ? 'NEEDS_IMPROVEMENT' : 'PASS';
  // Bind a reusable verdict to the downloaded manifest and current job results,
  // not merely to a public run/head marker. A PASS also requires all manifest
  // bytes/hashes to have passed the independent validation above. Unmanifested
  // fallback failure data and missing/unsafe-download diagnostics are bound too.
  const evidenceKey = digest(JSON.stringify({ version: 1, repository: config.repository,
    pr: config.pr, head: config.head, base: identity.base, runId: config.runId,
    windows: config.windowsResult, attest: config.attestResult, artifactURL: config.artifactURL,
    collection: evidence.files.has('collection.json') ? digest(evidence.files.get('collection.json')) : null,
    failure: evidence.files.has('worker-failure.json') ? digest(evidence.files.get('worker-failure.json')) : null,
    issues: evidence.issues }));
  return { status, diagnostics: diagnostics.slice(0, 100), notes: notes.slice(0, 100), claims, findings,
    media: [...media.values()], agentStatus: agent?.status, evidenceKey };
}

// Only right-side lines actually present in a returned diff hunk can anchor.
function rightSideLines(patch) {
  const lines = new Set();
  if (typeof patch !== 'string' || patch.length > LIMITS.text) return lines;
  let right = 0;
  let remaining = 0;
  for (const line of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) { right = Number(header[1]); remaining = Number(header[2] ?? 1); continue; }
    if (!remaining) continue;
    if (line.startsWith(' ') || line.startsWith('+')) {
      if (right > 0) lines.add(right);
      right++; remaining--;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) remaining = 0;
  }
  return lines;
}

function attachmentURL(value) {
  demand(typeof value === 'string' && value.length <= 2048 &&
    /^https:\/\/github\.com\/user-attachments\/assets\/[a-fA-F0-9-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(value),
  'Upload did not return a GitHub user-attachments URL');
  return value;
}

const JOURNAL_PREFIX = '<!-- ui-verification:media-journal v1 ';
const CHECKPOINT_KEY = new RegExp(`^${UUID}/(?:annotated\\.png|recording\\.mp4):[a-f0-9]{64}$`);
function checkpointAttachments(attachments) {
  const result = {};
  for (const [key, value] of Object.entries(attachments)) {
    if (!CHECKPOINT_KEY.test(key)) continue;
    try { result[key] = attachmentURL(value); }
    catch { continue; }
    demand(Object.keys(result).length <= LIMITS.targets * 2, 'Too many retained media checkpoints');
  }
  return result;
}

function currentAttachments(report, attachments) {
  const result = {};
  for (const media of report.media.filter(m => m.kind !== 'original')) {
    const key = `${media.path}:${media.sha256}`;
    if (!Object.hasOwn(attachments, key)) continue;
    try { result[key] = attachmentURL(attachments[key]); }
    catch { /* Invalid/stale mappings never authorize uploads or links. */ }
  }
  return result;
}

function mediaJournal(config, report, attachments, inlineRequested) {
  // Retention is not current proof. A failed/missing download must not erase
  // successful uploads; only currentAttachments may authorize reuse/rendering.
  const entries = Object.entries(checkpointAttachments(attachments)).sort(([a], [b]) => a.localeCompare(b));
  demand(entries.length <= LIMITS.targets * 2, 'Too many media journal entries');
  const payload = { version: 1, repository: config.repository, pr: config.pr, head: config.head,
    runId: config.runId, inlineRequested, attachments: entries };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  demand(encoded.length <= LIMITS.journal, 'Media journal exceeds review budget');
  return `${JOURNAL_PREFIX}${encoded} -->`;
}

// Only the trusted reporter's commit-pinned review can supply a journal. Worker
// evidence never supplies one. Syntax-valid checkpoints survive missing evidence
// in the hidden journal; only the separately returned current attachments match
// freshly verified media. Retained-only URLs are not displayed as current proof.
function readMediaJournal(review, config, report) {
  const empty = { attachments: {}, retainedAttachments: {}, inlineRequested: false };
  if (!isReporterReview(review) || review.commit_id !== config.head || review.state !== 'COMMENTED' ||
      typeof review.body !== 'string' || review.body.length > LIMITS.body || !review.body.includes(marker(config))) return empty;
  const inlineHeader = review.body.includes('\n\nMedia publication: **inline requested**\n\n');
  const artifactHeader = review.body.includes('\n\nMedia publication: **artifact links only**\n\n');
  const inlineRequested = inlineHeader || !artifactHeader &&
    (/^- Media upload failed for /m.test(review.body) || review.body.includes('![Annotated feature evidence]('));
  const fallback = { attachments: {}, retainedAttachments: {}, inlineRequested };
  const start = review.body.indexOf(JOURNAL_PREFIX);
  if (start < 0 || review.body.indexOf(JOURNAL_PREFIX, start + JOURNAL_PREFIX.length) >= 0) return fallback;
  const end = review.body.indexOf(' -->', start);
  if (end < 0 || end - start - JOURNAL_PREFIX.length > LIMITS.journal) return fallback;
  try {
    const encoded = review.body.slice(start + JOURNAL_PREFIX.length, end);
    demand(/^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'Invalid journal encoding');
    const bytes = Buffer.from(encoded, 'base64');
    demand(bytes.toString('base64') === encoded, 'Noncanonical journal encoding');
    const payload = json(bytes);
    demand(payload?.version === 1 && payload.repository === config.repository && payload.pr === config.pr &&
      payload.head === config.head && payload.runId === config.runId && typeof payload.inlineRequested === 'boolean',
    'Foreign media journal identity');
    demand(!(inlineHeader || artifactHeader) || payload.inlineRequested === inlineHeader, 'Inconsistent journal publication mode');
    const values = Object.create(null);
    for (const entry of list(payload.attachments, LIMITS.targets * 2)) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') continue;
      if (!Object.hasOwn(values, entry[0])) values[entry[0]] = entry[1];
    }
    const retainedAttachments = checkpointAttachments(values);
    return { attachments: currentAttachments(report, retainedAttachments), retainedAttachments,
      inlineRequested: inlineRequested || payload.inlineRequested };
  } catch { return fallback; }
}

function buildReview(config, report, files = [], attachments = {}, uploadErrors = [], publication = {}) {
  const run = `https://github.com/${config.repository}/actions/runs/${config.runId}`;
  const status = combinedVerdict(report.status, uploadErrors.length ? 'BLOCKED' : 'PASS');
  demand(HASH.test(report.evidenceKey), 'Missing evidence identity for review');
  const inlineRequested = publication.inlineRequested ?? (Object.keys(attachments).length > 0 || uploadErrors.length > 0);
  const journal = mediaJournal(config, report, publication.retainedAttachments ?? attachments, inlineRequested);
  const visibleLimit = LIMITS.body - journal.length - 2;
  // Reserve room for the journal AND every selected target's media, trimming
  // narrative before proof links if a many-target report approaches the limit.
  const narrativeBudget = Math.min(23_000, Math.max(3000, visibleLimit - 33_000));
  const ceiling = value => Math.floor(value * narrativeBudget / 23_000);
  const sections = [marker(config), `## UI verification — ${status}`, evidenceMarker(report.evidenceKey),
    `Exact tested head: \`${config.head}\``,
    `Media publication: **${inlineRequested ? 'inline requested' : 'artifact links only'}**`,
    `Windows: **${config.windowsResult}** · Final attestation: **${config.attestResult}**`,
    `[Run and logs](${run}) · [Download evidence artifacts](${config.artifactURL})`,
    'AI-assisted automated COMMENT review, not approval. Claims and findings below are agent-reported; media/receipt integrity is checked, not an independent confirmation of a product defect.',
    `Agent assessment: ${['FAIL', 'BLOCKED', 'NEEDS_IMPROVEMENT'].includes(report.agentStatus) ? report.agentStatus : 'none supplied'}.`,
    'Reporter-only retries revalidate downloaded evidence and update this same review without rerunning UI tests. A bounded hidden journal resumes only matching verified media; current evidence/upload failures remain non-successful. If review creation/update itself fails before its journal is saved, another runner may re-upload unjournaled attachments. Retry updates the review body only; existing inline comments may describe an earlier assessment.'];
  let budget = sections.join('\n\n').length;
  let truncated = false;
  function add(value, cap = visibleLimit - 500) {
    if (budget + value.length + 2 > Math.min(cap, visibleLimit - 500)) { truncated = true; return false; }
    sections.push(value); budget += value.length + 2; return true;
  }
  add('### Agent-reported tested claims — expected / observed');
  for (const c of report.claims) {
    if (!add(`- **${text(c.target, 80)} — ${text(c.claim, 200)}**\n  - Expected: ${text(c.expected, 200)}\n  - Observed: ${text(c.observed, 200)}\n  - Direct source: ${c.paths.slice(0, 5).map(p => text(p, 240)).join(', ')}`, ceiling(7000))) break;
  }
  if (!report.claims.length) add('No validated tested claims were supplied.');
  const comments = [];
  const changed = new Map(files.filter(f => f.status !== 'removed' && sourcePath(f.filename) === f.filename)
    .map(f => [f.filename, rightSideLines(f.patch)]));
  for (const category of ['product', 'test', 'environment', 'improvement']) {
    const rows = report.findings.filter(f => f.category === category);
    if (!rows.length) continue;
    add(`### Agent-reported ${category} findings`, ceiling(14000));
    for (const f of rows) {
      const body = `**${text(f.severity, 10)}: ${text(f.title, 180)}**\nExpected: ${text(f.expected, 180)}\nObserved: ${text(f.observed, 180)}\nReproduction: ${text(f.reproduction, 180)}\nReceipts: ${f.receipts.slice(0, 5).map(id => text(id, 100)).join(', ') || 'none'} (${f.receiptBound ? 'references resolved; assessment not independently confirmed' : 'unverified agent finding'})`;
      const anchor = f.path && changed.get(f.path)?.has(Number(f.line));
      add(`${body}\nSource: ${f.path ? text(f.path, 240) : 'not source-local'}${anchor ? ` (right line ${f.line}; also inline)` : ' (no verified diff anchor)'}`, ceiling(14000));
      if (anchor && comments.length < 40) comments.push({ path: f.path, line: Number(f.line), side: 'RIGHT', body });
    }
  }
  add('### Failure / setup / collection diagnostics');
  if (!report.diagnostics.length && !uploadErrors.length) add('No failed stages or collection errors reported.');
  for (const d of report.diagnostics) add(`- ${text(d, 650)}`, ceiling(21000));
  for (const error of uploadErrors) add(`- Media upload failed for ${text(error.path, 160)}. Inline publication did not succeed; artifact download remains available. ${text(error.reason, 160)}`, ceiling(23000));
  if (report.notes?.length) {
    add('### Corrected-tool-input / pre-execution notes (nonblocking)', ceiling(23000));
    add(report.status === 'PASS' ?
      'Rejected tool inputs were recovered: accepted executed receipts and final attestation passed. These notes are not failed executions or product defects.' :
      'Pre-execution input rejections alone do not indicate a product defect or failed execution. Recovery is not asserted for an incomplete run; see actual receipts and stage diagnostics.', ceiling(23000));
    for (const note of report.notes) add(`- ${text(note, 420)}`, ceiling(23000));
  }
  add('### Feature and diagnostic evidence');
  if (!report.media.length) add('No complete feature video + annotated screenshot + original screenshot chain is available. See failure diagnostics; this is not visual proof.');
  const urls = [];
  for (const m of report.media) {
    const key = `${m.path}:${m.sha256}`;
    const url = attachments[key] ? attachmentURL(attachments[key]) : null;
    const caption = m.kind === 'original' ? text(m.target, 40) :
      `${text(m.target, 40)} — ${text(m.story.title, 60)}; action: ${text(m.story.actionText, 60)}; expected: ${text(m.story.expected, 60)}; observed: ${text(m.story.observed, 60)}`;
    const label = m.diagnostic ? m.kind === 'original' ? 'Unannotated diagnostic screenshot (not story/PASS proof)' :
      m.kind === 'video' ? 'Diagnostic failed-test recording (not PASS proof)' : 'Diagnostic annotated screenshot (not PASS proof)' :
      m.kind === 'original' ? 'Preserved raw screenshot' : m.kind === 'video' ? 'Actual feature recording' : 'Annotated story screenshot';
    let block = `**${label}** — ${caption}\n`;
    if (url && m.kind !== 'original') {
      block += m.kind === 'video' ? `\n${url}\n` : `\n![${m.diagnostic ? 'Annotated diagnostic evidence' : 'Annotated feature evidence'}](${url})\n`;
    } else {
      block += `[Artifact download — ${text(m.path, 160)}](${config.artifactURL}) (locate this file in the downloaded artifact; ${m.kind === 'original' ? 'raw original preserved' : 'not embedded'}).`;
    }
    demand(add(block), 'Review budget cannot include every target media link');
    if (url && m.kind !== 'original') urls.push(url);
  }
  if (truncated) sections.push('Report display is bounded; download artifacts for full details.');
  sections.push(journal);
  const body = sections.join('\n\n');
  demand(body.length <= LIMITS.body, 'Review body exceeds limit');
  return { commit_id: config.head, event: 'COMMENT', body, comments, urls };
}

class API {
  constructor({ token, fetcher = fetch, timeoutMs = 60_000 }) {
    demand(positive(timeoutMs), 'Invalid GitHub API timeout');
    this.token = token; this.fetcher = fetcher; this.timeoutMs = timeoutMs;
  }
  async request(route, init = {}) {
    demand(typeof route === 'string' && !route.includes('..') && /^[\w/?=&.-]+$/.test(route), 'Invalid GitHub API route');
    const response = await this.fetcher(`https://api.github.com/${route}`, { ...init, redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' } });
    demand(response.ok, `GitHub review API failed (${response.status})`);
    return responseJSON(response);
  }
  async pages(route) {
    const rows = [];
    for (let page = 1; page <= 100; page++) {
      const data = await this.request(`${route}?per_page=100&page=${page}`);
      demand(Array.isArray(data), 'Malformed GitHub pagination');
      rows.push(...data);
      if (data.length < 100) return rows;
    }
    throw new Error('GitHub pagination limit exceeded');
  }
}

async function responseJSON(response) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    demand(total <= 8_000_000, 'GitHub response exceeds limit');
    chunks.push(Buffer.from(chunk));
  }
  return json(Buffer.concat(chunks));
}

async function uploadAttachment({ token, repositoryId, media, fetcher = fetch, timeoutMs = 180_000 }) {
  demand(/^(?:gh[po]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|[a-f0-9]{40})$/.test(token || ''),
    'Media upload requires a supported user OAuth/PAT, not GITHUB_TOKEN installation auth');
  demand(positive(timeoutMs), 'Invalid media upload timeout');
  demand(positive(repositoryId) && MEDIA.test(media.path) && media.bytes.length <= fileLimit(media.path) &&
    digest(media.bytes) === media.sha256 &&
    ['image/png', 'video/mp4'].includes(media.type), 'Invalid upload input');
  const query = new URLSearchParams({ name: path.posix.basename(media.path), content_type: media.type,
    repository_id: String(repositoryId) });
  const response = await fetcher(`https://uploads.github.com/user-attachments/assets?${query}`, {
    method: 'POST', redirect: 'error', body: media.bytes, signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  demand(response.ok, `GitHub media upload failed (${response.status}); user OAuth/PAT support required`);
  const data = await responseJSON(response);
  return attachmentURL(data.asset_url ?? data.url);
}

// Trusted reporter-local checkpoint, deliberately OUTSIDE downloaded evidence.
// Persist after EACH successful upload, so a failed batch never repeats it.
function checkpoint(config) {
  const directory = path.join(os.tmpdir(), `ui-report-${digest(`${config.repository}:${config.pr}:${config.runId}:${config.head}`)}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  noLinks(directory, true);
  const filename = path.join(directory, 'attachments.json');
  let state = { attachments: {} };
  try { state = json(readBounded(filename, LIMITS.text)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  demand(object(state) && object(state.attachments), 'Invalid reporter checkpoint');
  return { state, saveState: async value => {
    noLinks(directory, true);
    const temp = path.join(directory, `${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, filename);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  } };
}

function verifyReview(review, config, expectedBody, urls = []) {
  demand(positive(review?.id) && isReporterReview(review) &&
    review.commit_id === config.head && review.state === 'COMMENTED' &&
    typeof review.body === 'string' && review.body.includes(marker(config)) &&
    review.body.includes(config.head) && (!expectedBody || review.body === expectedBody) &&
    urls.every(url => review.body.includes(attachmentURL(url))) &&
    !/file:\/\/|[A-Za-z]:\\|\/(?:home|tmp|Users)\/|UI_EVIDENCE_DIRECTORY/.test(review.body),
  'Posted review readback did not match pinned report and media');
}

// Author fields come from the trusted GitHub API, never from evidence or prose.
// The login is unique on github.com; requiring Bot also rejects user-shaped
// fixtures/impersonations. This production reporter uses the Actions job token.
function isReporterReview(review) {
  return review?.user?.login === REPORTER_LOGIN && review.user.type === 'Bot';
}

function reviewVerdict(review, config) {
  const prefix = `${marker(config)}\n\n## UI verification — `;
  demand(typeof review?.body === 'string' && review.body.startsWith(prefix),
    'Existing reporter review lacks a valid verdict');
  const verdict = review.body.slice(prefix.length).split('\n', 1)[0];
  demand(VERDICTS.includes(verdict), 'Existing reporter review has an unknown verdict');
  return verdict;
}

// api: { request(route, init)->JSON, pages(route)->rows }
// upload: ({token,repositoryId,media})->GitHub attachment URL
// state/saveState: trusted local journal, NOT worker/candidate-provided content.
async function publishOnce(config, { api, evidence, mediaToken, upload = uploadAttachment,
  state = { attachments: {} }, saveState = async () => {} }) {
  demand(api && object(state.attachments), 'Missing API or invalid checkpoint');
  const root = `repos/${config.repository}`;
  const prRoute = `${root}/pulls/${config.pr}`;
  const metadata = await api.request(prRoute);
  demand(metadata?.head?.sha === config.head, 'Superseded PR head; no current review posted');
  demand(SHA.test(metadata?.base?.sha || ''), 'Missing PR base identity');
  const [files, reviews] = await Promise.all([api.pages(`${prRoute}/files`), api.pages(`${prRoute}/reviews`)]);
  // Validate current evidence even on the earliest duplicate path. In
  // particular, a prior PASS cannot green a retry with missing/broken downloads.
  const report = validateEvidence(config, evidence, { base: metadata.base.sha });
  const matching = rows => rows.filter(r => isReporterReview(r) &&
    typeof r.body === 'string' && r.body.includes(marker(config)))
    .sort((a, b) => Number(a.id) - Number(b.id))[0];
  let prior;
  let priorStatus;
  let inlineRequested = Boolean(mediaToken);
  // Zero diagnostics means current identity, every target's media chain,
  // collection integrity and both successful stages validated completely.
  // Reconcile BEFORE checking capacity/adding replacements, including when a
  // later readback reintroduces an obsolete key from the previous journal.
  // Incomplete evidence cannot establish obsolescence, so retain its checkpoints.
  const reconcile = attachments => checkpointAttachments(report.diagnostics.length === 0 ?
    currentAttachments(report, attachments) : attachments);
  // This is a retained checkpoint map, NOT a current proof/rendering map.
  state.attachments = reconcile(state.attachments);
  async function restore(candidate) {
    const readback = await api.request(`${prRoute}/reviews/${candidate.id}`);
    verifyReview(readback, config);
    demand(readback.id === candidate.id, 'Review identity changed during readback');
    priorStatus = reviewVerdict(readback, config);
    const journal = readMediaJournal(readback, config, report);
    // Prefer already-persisted URLs when another invocation uploaded the same
    // bytes. Unmatched but valid checkpoints remain hidden until current media
    // revalidates their exact path/hash; foreign URLs/candidate journals do not.
    state.attachments = reconcile({ ...state.attachments, ...journal.retainedAttachments });
    inlineRequested ||= journal.inlineRequested;
    prior = readback;
  }
  const initial = matching(reviews);
  if (initial) await restore(initial);
  const uploadErrors = [];
  let uploadFailure;
  async function uploadMissing() {
    if (!inlineRequested || uploadFailure) return;
    const reusable = currentAttachments(report, state.attachments);
    const missing = report.media.filter(m => m.kind !== 'original' && !reusable[`${m.path}:${m.sha256}`]);
    let repository;
    if (mediaToken && missing.length) {
      repository = await api.request(root);
      demand(positive(repository?.id), 'Missing numeric repository ID for upload');
    }
    for (const media of missing) {
      const key = `${media.path}:${media.sha256}`;
      try {
        demand(mediaToken, 'Inline media was requested earlier; missing attachments require UI_MEDIA_UPLOAD_TOKEN for reporter-only retry');
        demand(Object.keys(state.attachments).length < LIMITS.targets * 2,
          'Retained media checkpoint capacity reached; complete validated evidence is required before uploading replacements');
        const url = attachmentURL(await upload({ token: mediaToken, repositoryId: repository.id, media }));
        state.attachments[key] = url;
        await saveState(state);
      } catch (error) {
        uploadFailure = error;
        uploadErrors.push({ path: media.path,
          reason: `${safeErrorMessage(error, [mediaToken, api.token])} No automatic batch retry.` });
        break;
      }
    }
  }
  await uploadMissing();
  const current = await api.request(prRoute);
  demand(current?.head?.sha === config.head, 'Superseded PR head; no current review posted');
  // GitHub has no idempotency key for reviews: serialize this job by PR/run/head.
  const latest = await api.pages(`${prRoute}/reviews`);
  const raced = prior || matching(latest);
  if (raced) await restore(raced);
  // A raced review can reveal that inline publication was originally requested.
  // Process only newly discovered missing entries, never retry a failed batch.
  await uploadMissing();
  const pinned = await api.request(prRoute);
  demand(pinned?.head?.sha === config.head, 'Superseded PR head; no current review posted');
  const renderable = inlineRequested ? currentAttachments(report, state.attachments) : {};
  const review = buildReview(config, report, files, renderable, uploadErrors,
    { inlineRequested, retainedAttachments: state.attachments });
  const { urls, ...payload } = review;
  // PUT changes only our review body. Existing inline comments are not copied,
  // duplicated, resolved, or fabricated on retry; current findings stay in body.
  const evidenceMatches = Boolean(prior?.body.includes(evidenceMarker(report.evidenceKey)));
  const updated = Boolean(prior && prior.body !== payload.body);
  const posted = prior ? updated ?
    await api.request(`${prRoute}/reviews/${prior.id}`, { method: 'PUT', body: JSON.stringify({ body: payload.body }) }) :
    prior : await api.request(`${prRoute}/reviews`, { method: 'POST', body: JSON.stringify(payload) });
  demand(positive(posted?.id), 'Review creation returned no ID');
  if (prior) demand(posted.id === prior.id, 'Review update returned a different review ID');
  const readback = await api.request(`${prRoute}/reviews/${posted.id}`);
  verifyReview(readback, config, payload.body, urls);
  if (uploadFailure) throw uploadFailure;
  return { duplicate: Boolean(prior), updated, status: reviewVerdict(readback, config), priorStatus,
    currentStatus: report.status, evidenceMatches, review: readback };
}

// Serialize concurrent library calls in this process. Separate hosted jobs must
// also be serialized by PR/run/head (GitHub review creation has no idempotency key).
const inFlight = new Map();
async function publish(config, adapters) {
  const key = `${config.repository}:${config.pr}:${config.runId}:${config.head}`;
  const previous = inFlight.get(key) || Promise.resolve();
  let release;
  const done = new Promise(resolve => { release = resolve; });
  inFlight.set(key, done);
  try {
    await previous;
    return await publishOnce(config, adapters);
  } finally {
    release();
    if (inFlight.get(key) === done) inFlight.delete(key);
  }
}

async function main(env = process.env) {
  const config = parseConfig(env);
  demand(nonempty(env.GITHUB_TOKEN), 'Missing GITHUB_TOKEN');
  return publish(config, { api: new API({ token: env.GITHUB_TOKEN }), evidence: loadEvidence(config.evidenceDirectory),
    mediaToken: env.UI_MEDIA_UPLOAD_TOKEN, ...checkpoint(config) });
}

async function cli(env = process.env, { run = main, log = console.log, error = console.error } = {}) {
  try {
    const result = await run(env);
    demand(VERDICTS.includes(result?.status), 'Reporter returned no valid verdict');
    const message = `UI review ${result.updated ? 'updated' : result.duplicate ? 'already exists' : 'posted'}: ${result.status}.`;
    if (result.status === 'FAIL' || result.status === 'BLOCKED') {
      error(`${message} ${result.reason || 'Reported failure is non-successful; inspect the review and run diagnostics.'}`);
      return 1;
    }
    log(`${message}${result.status === 'NEEDS_IMPROVEMENT' ? ' Warning: improvement findings remain.' : ''}`);
    return 0;
  } catch (failure) {
    error(`UI review reporter failed: ${safeErrorMessage(failure, [env.GITHUB_TOKEN, env.UI_MEDIA_UPLOAD_TOKEN])}`);
    return 1;
  }
}

module.exports = { LIMITS, fileLimit, parseConfig, artifactURL, text, safeErrorMessage, sourcePath, loadEvidence, validateEvidence,
  marker, rightSideLines, attachmentURL, buildReview, API, uploadAttachment, verifyReview, isReporterReview, reviewVerdict,
  mediaJournal, readMediaJournal, publish, main, cli };
if (require.main === module) cli().then(code => { process.exitCode = code; });
