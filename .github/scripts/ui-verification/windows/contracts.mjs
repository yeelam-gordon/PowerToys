// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import path from 'node:path';

const fail = message => { throw new Error(message); };
const array = (value, label, min = 0) => {
  if (!Array.isArray(value) || value.length < min || value.length > 128) fail(`Invalid ${label}`);
  return value;
};
const interactions = ['invoke', 'click', 'set-value', 'scroll', 'scroll-into-view', 'focus'];
const pendingRecording = (receipts, target) => receipts.find(r => r.exitCode === 0 &&
  r.request.action === 'record_start' && (!target || r.request.target === target) &&
  !receipts.some(stop => stop.exitCode === 0 && stop.request.action === 'record_stop' &&
    stop.request.target === r.request.target && stop.data?.startReceiptId === r.id));
export function relativePath(value) {
  if (typeof value !== 'string' || value.length > 240 ||
      !/^[a-zA-Z0-9_. /\\-]+$/.test(value)) fail('Invalid relative path');
  const parts = value.replaceAll('/', '\\').split('\\');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(p))) fail('Unsafe relative path');
  return parts.join('\\');
}
export function validateGate(input) {
  if (!input || JSON.stringify(input).length > 256000) fail('Gate exceeds worker input budget');
  const gate = structuredClone(input);
  if (gate.version !== 1 || gate.eligible !== true) fail('Gate is not an eligible version 1 gate');
  for (const key of ['head', 'base']) if (!/^[a-f0-9]{40}$/.test(gate[key])) fail(`Invalid ${key}`);
  if (!Number.isSafeInteger(gate.pr) || gate.pr < 1) fail('Invalid pr');
  if (typeof gate.uiFingerprint !== 'string' || !/^[a-zA-Z0-9:_-]{16,160}$/.test(gate.uiFingerprint)) fail('Invalid uiFingerprint');
  if (gate.checklist !== undefined && (typeof gate.checklist !== 'string' || gate.checklist.length > 60000)) fail('Invalid checklist data');
  gate.directPaths = array(gate.directPaths, 'directPaths', 1).map(relativePath);
  const names = new Set();
  for (const target of array(gate.targets, 'targets', 1)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(target.name) || names.has(target.name)) fail('Duplicate/invalid target');
    names.add(target.name);
    target.directPaths = array(target.directPaths, 'target directPaths', 1).map(relativePath);
    if (target.directPaths.some(p => !gate.directPaths.includes(p))) fail('Target directPath outside gate');
    for (const key of ['projects', 'testProjects']) {
      target[key] = array(target[key], key, key === 'projects' ? 1 : 0).map(p => {
        p = relativePath(p);
        if (!/\.(csproj|vcxproj)$/i.test(p)) fail('Only individual project targets are allowed');
        return p;
      });
      if (new Set(target[key].map(p => p.toLowerCase())).size !== target[key].length) fail(`Duplicate ${key}`);
    }
    for (const exe of array(target.executables, 'executables', 1)) {
      if (typeof exe !== 'string' || !/^[a-zA-Z0-9_.?*-]+\.exe$/i.test(exe) || exe.length > 128) fail('Executables must be filename globs');
    }
  }
  if (gate.directPaths.some(p => !gate.targets.some(t => t.directPaths.includes(p)))) fail('Unmapped directPath');
  return gate;
}

export function validateAction(input, gate) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Expected operation object');
  const allowed = {
    scope: [], reference: ['path'], read_source: ['path'],
    essentials: [], build: ['target', 'project'], test: ['target', 'project', 'assembly'],
    launch: ['target', 'executable'], ui: ['target', 'args'],
    record_start: ['target', 'appPid'], record_stop: ['target'],
    annotate: ['target', 'screenshotReceipt', 'title', 'actionText', 'expected', 'observed', 'highlights'],
    powershell: ['target', 'script'], report: ['result'], submit: ['result'],
  };
  if (!Object.hasOwn(allowed, input.action)) fail('Unknown operation');
  if (Object.keys(input).some(k => k !== 'action' && !allowed[input.action].includes(k))) fail('Unknown operation field');
  if (allowed[input.action].includes('target') && !gate.targets.some(t => t.name === input.target)) fail('Unscoped target');
  const target = gate.targets.find(t => t.name === input.target);
  const action = structuredClone(input);
  if (['read_source', 'reference'].includes(action.action)) action.path = relativePath(action.path);
  if (action.action === 'reference' && !/\.md$/i.test(action.path)) fail('Only trusted Markdown references can be read');
  if (['build', 'test'].includes(action.action)) {
    action.project = relativePath(action.project);
    const projects = action.action === 'test' ? target.testProjects : [...target.projects, ...target.testProjects];
    if (!projects.includes(action.project)) fail('Project not in target scope');
  }
  if (action.action === 'test') {
    action.assembly = relativePath(action.assembly);
    const extension = /\.csproj$/i.test(action.project) ? 'exe' : 'dll';
    if (!new RegExp(`^x64\\\\Debug\\\\.+\\.${extension}$`, 'i').test(action.assembly)) fail(`Test ${extension} must be from x64\\Debug`);
  }
  if (action.action === 'launch') {
    action.executable = relativePath(action.executable);
    if (!/^x64\\Debug\\/i.test(action.executable)) fail('Launch must use this build output');
    const filename = path.win32.basename(action.executable);
    if (!target.executables.some(glob => new RegExp(`^${glob.replaceAll('.', '\\.').replaceAll('*', '.*').replaceAll('?', '.')}$`, 'i').test(filename))) fail('Executable not scoped');
  }
  if (action.action === 'ui') {
    array(action.args, 'winapp args', 1);
    if (action.args.length > 48 || action.args.some(a => typeof a !== 'string' || a.length > 1000 || /[\r\n\0]/.test(a))) fail('Invalid winapp args');
    if (!['inspect', 'search', 'get-property', 'get-value', 'screenshot', 'invoke', 'click', 'set-value',
      'focus', 'scroll', 'scroll-into-view', 'wait-for', 'list-windows', 'get-focused', 'status'].includes(action.args[0])) fail('Unsupported winapp UI verb');
    if (action.args.some(a => /^(--help|-h|--version|--cli-schema)$/.test(a))) fail('Help is not live UI evidence');
    if (action.args.filter(a => a === '-a').length !== 1 ||
        action.args.some(a => /^(--(app|application|pid|process|window)([-=]|$)|-a.+|-w($|.))/i.test(a))) fail('UI commands must use exactly one canonical -a PID and no alternate target');
    if (action.args[0] === 'screenshot' && action.args.some(a => /^(--output|-o)(=|$)/.test(a))) fail('Screenshot output is assigned by the driver');
  }
  if (action.action === 'powershell' && (typeof action.script !== 'string' || !action.script.trim() || action.script.length > 24000)) fail('Invalid candidate script');
  if (action.action === 'record_start' && (!Number.isSafeInteger(action.appPid) || action.appPid < 1)) fail('Recording requires a launch PID');
  if (action.action === 'annotate') {
    if (typeof action.screenshotReceipt !== 'string' || !action.screenshotReceipt.trim() || action.screenshotReceipt.length > 80) fail('Invalid screenshot receipt');
    for (const [key, limit] of [['title', 240], ['actionText', 600], ['expected', 1000], ['observed', 1000]]) {
      if (typeof action[key] !== 'string' || !action[key].trim() || action[key].length > limit || action[key].includes('\0')) fail(`Invalid story ${key}`);
    }
    if (array(action.highlights, 'story highlights', 1).length > 8) fail('Too many story highlights');
    for (const box of action.highlights) {
      if (!box || Object.keys(box).some(key => !['x', 'y', 'width', 'height', 'label'].includes(key)) ||
          ['x', 'y', 'width', 'height'].some(key => !Number.isSafeInteger(box[key]) || box[key] < (['width', 'height'].includes(key) ? 1 : 0) || box[key] > 8192) ||
          typeof box.label !== 'string' || !box.label.trim() || box.label.length > 180) fail('Invalid story highlight');
    }
  }
  if (action.action === 'report') validateFindings(gate, action.result);
  return action;
}

export function validateFindings(gate, result) {
  if (!result || !['FAIL', 'BLOCKED', 'NEEDS_IMPROVEMENT'].includes(result.status) ||
      result.head !== gate.head || result.base !== gate.base || result.pr !== gate.pr) fail('Invalid findings identity/status');
  for (const finding of array(result.findings, 'findings', 1)) {
    if (!['product', 'test', 'environment', 'improvement'].includes(finding.category) ||
        !['error', 'warning', 'info'].includes(finding.severity)) fail('Invalid finding category/severity');
    for (const [key, limit] of [['title', 240], ['expected', 2000], ['observed', 2000], ['reproduction', 3000]]) {
      if (typeof finding[key] !== 'string' || !finding[key].trim() || finding[key].length > limit) fail(`Invalid finding ${key}`);
    }
    if (finding.path !== undefined && !gate.directPaths.includes(relativePath(finding.path))) fail('Finding path outside direct UI scope');
    if (finding.line !== undefined && (!finding.path || !Number.isSafeInteger(finding.line) || finding.line < 1)) fail('Invalid finding line');
    if (array(finding.receipts, 'finding receipts').some(id => typeof id !== 'string' || id.length > 80)) fail('Invalid finding receipt');
  }
  return result;
}

export function assertReady(action, receipts, gate, sourceRoot) {
  const ok = receipts.filter(r => r.exitCode === 0);
  if (['scope', 'reference', 'read_source', 'essentials', 'report', 'submit'].includes(action.action)) return;
  if (!ok.some(r => r.request.action === 'essentials')) fail('Build essentials first');
  if (action.action === 'build') return;
  const target = gate.targets.find(t => t.name === action.target);
  for (const project of new Set([...target.projects, ...target.testProjects])) {
    if (!ok.some(r => r.request.action === 'build' && r.request.target === target.name && r.request.project === project)) fail(`Build required: ${project}`);
  }
  if (action.action === 'test' && !ok.some(r => r.request.action === 'build' &&
      r.request.target === target.name && r.request.project === action.project &&
      (/\.csproj$/i.test(action.project) ? r.data?.projectTargetPath?.replace(/\.dll$/i, '.exe') : r.data?.projectTargetPath)?.toLowerCase() ===
        path.win32.join(sourceRoot, action.assembly).toLowerCase())) fail('Test executable/assembly differs from built project TargetPath');
  if (action.action === 'launch') {
    const executable = path.win32.join(sourceRoot, action.executable).toLowerCase();
    if (!ok.some(r => r.request.action === 'build' && r.request.target === target.name &&
        target.projects.includes(r.request.project) &&
        r.data?.projectTargetPath?.replace(/\.dll$/i, '.exe').toLowerCase() === executable)) fail('Launch differs from scoped project TargetPath; module adapter required');
  }
  if (action.action === 'ui') {
    const index = action.args.indexOf('-a');
    const appPid = Number(action.args[index + 1]);
    if (!Number.isSafeInteger(appPid) || appPid < 1 ||
        !ok.some(r => r.request.action === 'launch' && r.request.target === target.name && r.data?.appPid === appPid && r.data?.ready === true)) fail('UI requires a host-receipted ready launch PID');
    const active = pendingRecording(receipts, target.name);
    if (active && active.data?.appPid !== appPid) fail('UI PID differs from the active recording PID');
    if (interactions.includes(action.args[0]) && !active) fail('Start live recording before the tested interaction');
  }
  if (action.action === 'record_start') {
    if (pendingRecording(receipts)) fail('Stop the active recording before starting another');
    if (!ok.some(r => r.request.action === 'launch' && r.request.target === target.name &&
        r.data?.appPid === action.appPid && r.data?.ready === true)) fail('Recording requires a host-receipted ready launch PID');
  }
  if (action.action === 'record_stop' && !pendingRecording(receipts, target.name)) fail('No active recording for target');
  if (action.action === 'annotate' && !ok.some(r => r.id === action.screenshotReceipt &&
      r.request.target === target.name && r.request.action === 'ui' && r.request.args[0] === 'screenshot' &&
      r.artifacts?.some(a => a.name === 'screenshot.png' && /^[a-f0-9]{64}$/.test(a.sha256)))) {
    fail('Annotation requires an actual same-target raw screenshot receipt');
  }
}

export function validateResult(gate, receipts, result, sourceRoot) {
  if (!result || result.status !== 'PASS' || result.head !== gate.head || result.base !== gate.base ||
      result.pr !== gate.pr || result.uiFingerprint !== gate.uiFingerprint) fail('Result identity/status mismatch');
  const rows = array(result.targets, 'result targets', gate.targets.length);
  if (rows.length !== gate.targets.length || new Set(rows.map(t => t.name)).size !== rows.length) fail('Missing/duplicate target results');
  if (receipts.some(r => r.exitCode !== 0)) fail('Failed/blocked operation in receipts');
  if (pendingRecording(receipts)) fail('Unfinalized recording');
  if (new Set(receipts.map(r => r.id)).size !== receipts.length) fail('Duplicate receipt IDs');
  for (let index = 0; index < receipts.length; index++) assertReady(receipts[index].request, receipts.slice(0, index), gate, sourceRoot);
  for (const reference of ['SKILL.md', 'references\\scenarios\\index.md', 'references\\scenarios\\pr-validation.md',
    'references\\winapp-ui-testing.md', 'references\\pre-flight.md', 'references\\reporting-format.md',
    'references\\environment-setup.md', 'references\\modules\\README.md']) {
    if (!receipts.some(r => r.request.action === 'reference' && r.request.path === reference)) fail(`Trusted skill read missing: ${reference}`);
  }
  const receiptMap = new Map(receipts.map(r => [r.id, r]));
  for (const target of gate.targets) {
    const row = rows.find(r => r.name === target.name);
    if (!row || row.status !== 'PASS') fail(`Target not passed: ${target.name}`);
    const scoped = receipts.filter(r => r.request.target === target.name);
    const get = action => scoped.filter(r => r.request.action === action);
    if (!receipts.some(r => r.request.action === 'essentials')) fail('No essentials receipt');
    for (const project of new Set([...target.projects, ...target.testProjects])) {
      if (!get('build').some(r => r.request.project === project)) fail(`Unbuilt project: ${project}`);
    }
    for (const project of target.testProjects) {
      if (!get('test').some(r => r.request.project === project && r.data?.passedTests > 0 && r.data?.failedTests === 0 && r.data?.skippedTests === 0)) fail(`Unverified test project: ${project}`);
    }
    const outputPrefix = path.win32.join(sourceRoot, 'x64', 'Debug') + '\\';
    if (!get('launch').some(r => r.data?.ready && Number.isSafeInteger(r.data.appPid) && r.data.executable?.toLowerCase().startsWith(outputPrefix.toLowerCase()))) fail(`Missing exact-path ready launch: ${target.name}`);
    const ui = get('ui');
    if (ui.length < 4 || !ui.some(r => r.request.args[0] === 'screenshot' &&
        r.artifacts?.some(a => a.bytes > 8 && /^[a-f0-9]{64}$/.test(a.sha256)))) fail(`Live UI floor not met: ${target.name}`);
    const liveInteractions = ui.filter(r => interactions.includes(r.request.args[0]));
    if (!liveInteractions.length) fail(`No live interaction: ${target.name}`);
    const coveredPaths = new Set();
    for (const item of array(row.items, 'checklist items', 1)) {
      if (item.status !== 'PASS' || typeof item.claim !== 'string' || !item.claim.trim() ||
          typeof item.observed !== 'string' || !item.observed.trim()) fail('Invalid checklist verdict');
      for (const directPath of array(item.directPaths, 'item directPaths', 1).map(relativePath)) {
        if (!target.directPaths.includes(directPath)) fail('Checklist directPath outside target');
        coveredPaths.add(directPath);
      }
      const evidence = array(item.receipts, 'item receipts', 2).map(id => receiptMap.get(id));
      if (evidence.some(r => !r || r.request.target !== target.name) ||
          !evidence.some(r => r.request.action === 'ui' && r.request.args[0] === 'screenshot') ||
          !evidence.some(r => r.request.action === 'ui' && ['wait-for', 'get-property', 'get-value'].includes(r.request.args[0]))) fail('Checklist needs observed UI assertion and screenshot receipts');
      const matchingAssertions = evidence.filter(r => r.request.action === 'ui' &&
          ['wait-for', 'get-property', 'get-value'].includes(r.request.args[0]) &&
            (r.output?.includes(item.expected) ||
              (r.request.args[0] === 'wait-for' && r.request.args.includes('--value') &&
                r.request.args[r.request.args.indexOf('--value') + 1] === item.expected)));
      if (typeof item.expected !== 'string' || !item.expected.trim() ||
          !matchingAssertions.length) fail('Expected value absent from observed UI assertion receipt');
      const story = evidence.find(r => r.request.action === 'annotate' &&
        r.data?.title === item.claim && r.data?.expected === item.expected && r.data?.observed === item.observed &&
        r.artifacts?.some(a => a.name === 'annotated.png' && a.bytes > 8 && /^[a-f0-9]{64}$/.test(a.sha256)));
      const raw = evidence.find(r => r.id === story?.data?.screenshotReceipt &&
        r.request.action === 'ui' && r.request.args[0] === 'screenshot');
      if (!story || !raw || story.data.sourceSha256 !== raw.artifacts?.find(a => a.name === 'screenshot.png')?.sha256) {
        fail('Checklist needs a matching annotated story and preserved raw screenshot');
      }
      const video = evidence.find(r => r.request.action === 'record_stop' &&
        r.data?.frames > 0 && r.data?.elapsedMs > 0 && r.data?.width > 0 && r.data?.height > 0 && r.data?.codec === 'h264' &&
        r.artifacts?.some(a => a.name === 'recording.mp4' && a.bytes > 32 && /^[a-f0-9]{64}$/.test(a.sha256)));
      const start = receipts.find(r => r.id === video?.data?.startReceiptId && r.request.action === 'record_start' &&
        r.request.target === target.name && r.data?.appPid === video?.data?.appPid);
      const between = r => start && video && receipts.indexOf(start) < receipts.indexOf(r) && receipts.indexOf(r) < receipts.indexOf(video);
      const recorded = r => between(r) && Number(r.request.args[r.request.args.indexOf('-a') + 1]) === start.data.appPid;
      if (!start || !recorded(raw) || !matchingAssertions.some(recorded) ||
          !liveInteractions.some(recorded)) fail('Checklist needs finalized live video covering the tested interaction, assertion and screenshot');
    }
    if (target.directPaths.some(p => !coveredPaths.has(p))) fail(`Unverified directPath in target: ${target.name}`);
  }
  return { status: 'PASS', head: gate.head, base: gate.base, pr: gate.pr, uiFingerprint: gate.uiFingerprint, targets: rows };
}
