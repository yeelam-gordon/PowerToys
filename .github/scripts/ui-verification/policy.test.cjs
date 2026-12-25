// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reviewGate, cleanSummary, directUI, selectTargets, projection, digest, reusable } = require('./policy.cjs');
const { API, evaluate } = require('./gate.cjs');
const { candidates } = require('./controller.cjs');
const bot = { id: 99, login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
const head = 'a'.repeat(40);
const clean = { id: 10, user: bot, commit_id: head, state: 'COMMENTED',
  submitted_at: '2026-12-01T10:00:00Z', body: 'Copilot reviewed all changed files and generated no comments.' };
const oldComment = { user: bot, created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z' };
const input = overrides => ({ head, reviews: [clean], reviewComments: [], threads: [], issueComments: [], ...overrides });
test('clean completed current-head review permits normal summary prose', () => assert.equal(reviewGate(input()).eligible, true));
for (const state of ['PENDING', 'DISMISSED', 'CHANGES_REQUESTED']) {
  test(`latest ${state} review blocks`, () => assert.equal(reviewGate(input({ reviews: [{ ...clean, state }] })).eligible, false));
}
test('no review and stale head block', () => {
  assert.equal(reviewGate(input({ reviews: [] })).eligible, false);
  assert.equal(reviewGate(input({ reviews: [{ ...clean, commit_id: 'b'.repeat(40) }] })).eligible, false);
});
test('resolving every finding without new clean review is insufficient', () => {
  const data = input({ reviewComments: [{ ...oldComment, pull_request_review_id: 10 }],
    threads: [{ isResolved: true, comments: [{ reviewId: 10 }] }] });
  assert.equal(reviewGate(data).eligible, false);
  assert.equal(reviewGate({ ...data, reviews: [clean, { ...clean, id: 11 }] }).eligible, true);
});
test('all unresolved threads block, even human or outdated', () => {
  assert.equal(reviewGate(input({ threads: [{ isResolved: false, comments: [] }] })).eligible, false);
});
test('latest review per identity, never an old clean review or clean alias', () => {
  assert.equal(reviewGate(input({ reviews: [{ ...clean, id: 12, state: 'DISMISSED' }, clean] })).eligible, false);
  assert.equal(reviewGate(input({ reviews: [clean, { ...clean, id: 11,
    user: { id: 100, login: 'copilot-pull-request-reviewer', type: 'Bot' }, commit_id: 'old' }] })).eligible, false);
});
test('summary recognizes explicit zero findings but fails closed on unknown or contradictory summaries', () => {
  for (const body of ['## Pull request overview\nCopilot reviewed 2 out of 2 changed files and generated no comments.',
    'Copilot reviewed 2 out of 2 changed files in this pull request and generated no comments.',
    'Copilot generated no new comments.', '**Findings:** None', '- **Comments generated:** 0 new']) {
    assert.equal(cleanSummary({ ...clean, body }), true, body);
  }
  for (const body of ['', 'Review skipped', '**Findings:** 1\nCopilot generated no new comments.',
    '> **Findings:** None', 'Example: 0 open findings', '```\nFindings: None\n```',
    '**Findings:** None\nPreviously missed (1)', '~~~markdown\nFindings: None\n~~~',
    'Copilot quotes an example that generated no comments.']) {
    assert.equal(cleanSummary({ ...clean, body }), false, body);
  }
});
test('failed, skipped and incomplete review cannot be rescued by a zero count or approval', () => {
  for (const body of ['Review skipped', 'Review failed', 'Review was incomplete',
    "Copilot couldn't review these files.", 'Copilot was unable to review this pull request.',
    'One or more issues must be addressed before approval',
    'Copilot reviewed 0 out of 2 changed files in this pull request and generated no comments.',
    'Copilot reviewed 1 out of 2 changed files in this pull request and generated no comments.']) {
    for (const state of ['COMMENTED', 'APPROVED']) {
      assert.equal(cleanSummary({ ...clean, state, body: `${body}\nFindings: None` }), false, body);
    }
  }
});
test('observed v2 closer-look summary with zero issues is not a clean review, including approval', () => {
  // Public microsoft/PowerToys#53036, review 6462759323.
  const body = '<!-- ccr-overview-v2 -->\n\n### 🔵 Needs a closer look\n\n' +
    'Human assessment is needed because archive-reuse, PR-selection, and baseline-comparison edge cases ' +
    'could produce misleading verification results or leave unverified scope unreported.\n\n**No open issues** 🎉';
  for (const state of ['COMMENTED', 'APPROVED']) {
    assert.equal(cleanSummary({ ...clean, state, body }), false);
    assert.equal(cleanSummary({ ...clean, state, body: '<!-- ccr-overview-v2 -->\n\n### 🟡 Changes recommended\n' +
      '<summary><strong>3 open issues</strong></summary>\nFindings: None' }), false);
  }
});
test('captured v2 Approval recommended disposition is clean; unknown, quoted or contradictory dispositions block', () => {
  // Captured fixture in mfittko/dev-loops#2291, linked from issue #2290.
  const body = '<!-- ccr-overview-v2 -->\n## Copilot review overview\n\n### 🟢 Approval recommended\n\n' +
    'Reviewed the changes and everything looks good. No blocking concerns were found.';
  assert.equal(cleanSummary({ ...clean, body }), true);
  assert.equal(cleanSummary({ ...clean, body: body.replace('🟢 ', '') }), true);
  for (const invalid of [body.replace('Approval recommended', 'New disposition'),
    body.replace('### 🟢 Approval recommended', '> ### 🟢 Approval recommended'),
    body.replace('### 🟢 Approval recommended', '```\n### 🟢 Approval recommended\n```'),
    body + '\n<summary><strong>1 open issue</strong></summary>',
    body + "\nCopilot couldn't review these files.", body + '\n### 🔵 Needs a closer look']) {
    assert.equal(cleanSummary({ ...clean, body: invalid }), false);
    assert.equal(cleanSummary({ ...clean, state: 'APPROVED', body: invalid }), false);
  }
  assert.equal(reviewGate(input({ reviews: [{ ...clean, body }],
    reviewComments: [{ pull_request_review_id: clean.id }] })).eligible, false);
});
test('pending human review and outstanding Copilot request block', () => {
  assert.equal(reviewGate(input({ reviews: [clean, { id: 11, state: 'PENDING', user: { id: 2 } }] })).eligible, false);
  assert.equal(reviewGate(input({ requestedReviewers: [bot] })).eligible, false);
});
test('new Copilot conversation comment blocks; human comment does not', () => {
  const comment = { user: bot, created_at: '2026-12-01T10:01:00Z', updated_at: '2026-12-01T10:01:00Z' };
  assert.equal(reviewGate(input({ issueComments: [comment] })).eligible, false);
  assert.equal(reviewGate(input({ issueComments: [{ ...comment, user: { id: 2, type: 'User', login: 'human' } }] })).eligible, true);
});
test('new finding attached to an older review after the clean review blocks', () => {
  assert.equal(reviewGate(input({ reviewComments: [{ pull_request_review_id: 1, user: bot,
    created_at: '2026-12-01T10:01:00Z', updated_at: '2026-12-01T10:01:00Z' }] })).eligible, false);
});
test('edits to old Copilot issue and inline comments invalidate a later clean review', () => {
  for (const field of ['issueComments', 'reviewComments']) {
    const edited = { ...oldComment, pull_request_review_id: 1, updated_at: '2026-12-01T10:01:00Z' };
    assert.equal(reviewGate(input({ [field]: [oldComment] })).eligible, true);
    assert.equal(reviewGate(input({ [field]: [edited] })).reason, 'new-copilot-conversation-comment');
    assert.equal(reviewGate(input({ [field]: [{ ...edited, updated_at: clean.submitted_at }] })).eligible, false);
  }
});
test('unknown comment authors or Copilot timestamps fail closed, not silently clean', () => {
  for (const field of ['issueComments', 'reviewComments']) {
    for (const comment of [{ pull_request_review_id: 1 }, { ...oldComment, user: null },
      { ...oldComment, created_at: undefined }, { ...oldComment, updated_at: undefined },
      { ...oldComment, updated_at: 'invalid' }, { ...oldComment, updated_at: '2020' },
      { ...oldComment, updated_at: '2026-12-01T08:00:00Z' }]) {
      assert.equal(reviewGate(input({ [field]: [comment] })).eligible, false);
    }
  }
});
test('a human using a recognized bot login cannot supply a clean review or Bot request', () => {
  const human = { ...bot, type: 'User' };
  assert.equal(reviewGate(input({ reviews: [{ ...clean, user: human }] })).reason, 'no-copilot-review');
  assert.equal(reviewGate(input({ requestedReviewers: [human] })).reason, 'review-requested');
});
for (const filename of ['src/modules/peek/Peek.UI/Window.xaml',
  'src/modules/fancyzones/editor/MainWindow.xaml.cs', 'src/modules/NewPlus/res/Menu.rc',
  'src/modules/powerrename/PowerRenameUI.cpp', 'src/settings-ui/Settings.UI/Assets/icon.svg',
  'src/modules/Hosts/Hosts/Resources/en-US/Resources.resw']) {
  test(`direct UI: ${filename}`, () => assert.equal(directUI({ filename }), true));
}
for (const filename of ['src/common/utils/Foo.cpp', 'src/modules/Hosts/Hosts/Models/Host.cs',
  'src/modules/AdvancedPaste/AdvancedPaste/ViewModels/MainViewModel.cs',
  'src/modules/Hosts/Hosts.UnitTests/WindowTests.cs', 'tools/build/build.ps1', 'README.md']) {
  test(`not indirect UI: ${filename}`, () => assert.equal(directUI({ filename }), false));
}
test('native changed UI call counts but context-only UI call does not', () => {
  const filename = 'src/modules/widget/main.cpp';
  assert.equal(directUI({ filename, patch: '@@ -1 +1 @@\n-ShowWindow(a, SW_HIDE);\n+ShowWindow(a, SW_SHOW);' }), true);
  assert.equal(directUI({ filename, patch: '@@ -1 +1 @@\n ShowWindow(a, SW_HIDE);\n-int x=1;\n+int x=2;' }), false);
  assert.equal(directUI({ filename, patch: '@@ -1 +1 @@ LRESULT MainWndProc(HWND hwnd)\n-int x=1;\n+int x=2;' }), true);
  assert.equal(directUI({ filename: 'src/modules/ZoomIt/ZoomIt.cpp',
    patch: '@@ -1 +1 @@\n-case WM_LBUTTONDOWN:\n+case WM_RBUTTONDOWN:' }), true);
  assert.equal(directUI({ filename: 'src/modules/widget/Core/main.hpp',
    patch: '@@ -1 +1 @@\n-ShowWindow(a, SW_HIDE);\n+ShowWindow(a, SW_SHOW);' }), true);
  assert.equal(directUI({ filename: 'src/modules/widget/Core/main.hpp',
    patch: '@@ -1 +1 @@\n ShowWindow(a, SW_HIDE);\n-int x=1;\n+int x=2;' }), false);
});
test('rename out of UI still direct; delete resource still direct', () => {
  assert.equal(directUI({ filename: 'src/modules/a/Core/a.dat', previous_filename: 'src/modules/a/Views/a.xaml' }), true);
  assert.equal(directUI({ filename: 'src/modules/a/Views/a.xaml', status: 'removed' }), true);
});
const tree = [
  { path: 'src/modules/a/App/App.csproj', sha: 'p' },
  { path: 'src/modules/a/ModuleInterface/ModuleInterface.vcxproj', sha: 'q' },
  { path: 'src/modules/a/App/MainWindow.xaml', sha: 'old' },
  { path: 'src/modules/a/Tests/A.UITests/A.UITests.csproj', sha: 't' },
  { path: 'src/modules/a/Core/Core.csproj', sha: 'c' },
];
test('target selection includes nearest UI, interface, tests, not unrelated backend', () => {
  const selected = selectTargets([{ filename: 'src/modules/a/App/MainWindow.xaml' }], tree);
  assert.deepEqual(selected.blocked, []);
  assert.deepEqual(selected.targets[0].projects, ['src/modules/a/App/App.csproj', 'src/modules/a/ModuleInterface/ModuleInterface.vcxproj']);
  assert.equal(selected.targets[0].testProjects.length, 1);
});
test('unknown shared UI and unsupported module never silently disappear', () => {
  const selected = selectTargets([{ filename: 'src/common/UI/Foo.xaml' }, { filename: 'src/modules/b/View.xaml' }], tree);
  assert.equal(selected.blocked.length, 2);
});
test('settings library UI includes the standalone Settings entry instead of trying to launch a DLL', () => {
  const library = 'src/settings-ui/Settings.UI.Library/Settings.UI.Library.csproj';
  const entry = 'src/settings-ui/Settings.UI/PowerToys.Settings.csproj';
  const selected = selectTargets([{ filename: 'src/settings-ui/Settings.UI.Library/Controls/Card.xaml' }], [library, entry]);
  assert.deepEqual(selected.blocked, []);
  assert.deepEqual(selected.targets[0].projects, [library, entry].sort());
  assert.deepEqual(selected.targets[0].executables, ['PowerToys.Settings.exe']);
});
for (const [module, entry, executable] of [
  ['AdvancedPaste', 'src/modules/AdvancedPaste/AdvancedPaste/AdvancedPaste.csproj', 'PowerToys.AdvancedPaste.exe'],
  ['colorPicker', 'src/modules/colorPicker/ColorPickerUI/ColorPickerUI.csproj', 'PowerToys.ColorPickerUI.exe'],
  ['fancyzones', 'src/modules/fancyzones/editor/FancyZonesEditor/FancyZonesEditor.csproj', 'PowerToys.FancyZonesEditor.exe'],
]) {
  test(`known standalone ${module} keeps its explicit current-head UI entry`, () => {
    const library = `src/modules/${module}/Shared/Shared.csproj`;
    const selected = selectTargets([{ filename: `src/modules/${module}/Shared/Controls/View.xaml` }], [library, entry]);
    assert.deepEqual(selected.blocked, []);
    assert.ok(selected.targets[0].projects.includes(entry));
    assert.deepEqual(selected.targets[0].executables, [executable]);
  });
}
test('rename cross module requires both owners and deletion maps trusted project', () => {
  assert.equal(selectTargets([{ filename: 'src/modules/b/New.xaml',
    previous_filename: 'src/modules/a/App/MainWindow.xaml' }], tree).blocked.length, 1);
  assert.equal(selectTargets([{ filename: 'src/modules/a/App/Removed.xaml', status: 'removed' }], tree).targets.length, 1);
});
test('UI fingerprint ignores non-UI-only commits but changes for UI additions/deletions/rename', () => {
  const file = { filename: 'src/modules/a/App/MainWindow.xaml', status: 'modified' };
  const next = tree.map(f => f.path === file.filename ? { ...f, sha: 'new' } : f);
  const hash = digest(projection([file], tree, next));
  assert.equal(hash, digest(projection([file, { filename: 'src/common/utils/Foo.cpp', status: 'modified' }], tree, next)));
  assert.notEqual(hash, digest(projection([{ ...file, status: 'removed' }], tree, [])));
  assert.notEqual(hash, digest(projection([{ ...file, status: 'added' }], [], next)));
  assert.notEqual(hash, digest(projection([{ ...file, status: 'renamed', previous_filename: 'src/modules/a/App/Old.xaml' }], tree, next)));
});
const cache = { pr: 1, fingerprint: 'f', policyDigest: 'p', workflowId: 7, defaultBranch: 'main' };
const run = { conclusion: 'success', status: 'completed', workflow_id: 7, event: 'workflow_dispatch', head_branch: 'main' };
const artifacts = [{ name: 'ui-success-v1-pr1-f-p', size_in_bytes: 10, expired: false }];
test('reuse requires successful completed trusted workflow and explicit success receipt', () => {
  assert.equal(reusable(run, artifacts, cache), true);
  for (const conclusion of ['failure', 'cancelled', 'skipped', null, 'timed_out']) {
    assert.equal(reusable({ ...run, conclusion }, artifacts, cache), false);
  }
  assert.equal(reusable({ ...run, status: 'in_progress' }, artifacts, cache), false);
  assert.equal(reusable({ ...run, workflow_id: 99 }, artifacts, cache), false);
  assert.equal(reusable(run, [], cache), false);
  assert.equal(reusable(run, [{ ...artifacts[0], expired: true }], cache), false);
  assert.equal(reusable(run, artifacts, { ...cache, fingerprint: 'new-ui' }), false);
});
test('REST pagination reads every page; blocks foreign next links', async () => {
  const responses = [
    { data: [{ id: 1 }], link: '<https://api.github.com/repos/a/b/reviews?page=2>; rel="next"' },
    { data: [{ id: 2 }], link: null },
  ];
  const api = new API({ repository: 'a/b', token: 'test', fetcher: async () => {
    const response = responses.shift();
    return { ok: true, json: async () => response.data, headers: { get: () => response.link } };
  } });
  assert.deepEqual(await api.pages('repos/a/b/reviews'), [{ id: 1 }, { id: 2 }]);
  await assert.rejects(() => api.request('https://evil.example/steal'), /Foreign/);
});
test('paged review findings cannot be hidden on a later page', async () => {
  const api = new API({ repository: 'a/b', token: 'test' });
  let page = 0;
  api.request = async () => ++page === 1 ?
    { data: [], link: '<https://api.github.com/repos/a/b/comments?page=2>; rel="next"' } :
    { data: [{ pull_request_review_id: 10 }], link: null };
  assert.equal(reviewGate(input({ reviewComments: await api.pages('repos/a/b/comments') })).eligible, false);
});
test('GraphQL paginates review threads and never silently truncates comments', async () => {
  const api = new API({ repository: 'a/b', token: 'test' });
  let page = 0;
  api.request = async () => ({ data: { data: { repository: { pullRequest: { reviewThreads: {
    nodes: [{ isResolved: ++page === 1, comments: { nodes: [], pageInfo: { hasNextPage: false } } }],
    pageInfo: { hasNextPage: page === 1, endCursor: 'next' },
  } } } } } });
  const threads = await api.threads(1);
  assert.equal(threads.length, 2);
  assert.equal(reviewGate(input({ threads })).eligible, false);
});
test('the sole GraphQL reviewer source paginates late Bot requests and preserves human type', async () => {
  const api = new API({ repository: 'a/b', token: 'test' });
  let page = 0;
  api.request = async () => ({ data: { data: { repository: { pullRequest: { reviewRequests: {
    nodes: ++page === 1 ? [{ requestedReviewer: { __typename: 'User', login: bot.login } }] :
      [{ requestedReviewer: { __typename: 'Bot', login: 'copilot-pull-request-reviewer' } }],
    pageInfo: { hasNextPage: page === 1, endCursor: 'next' },
  } } } } } });
  assert.equal(reviewGate(input({ requestedReviewers: await api.reviewRequests(1) })).eligible, false);
});
test('GraphQL thread and request pagination rejects nonconsecutive cursor cycles', async () => {
  for (const method of ['threads', 'reviewRequests']) {
    const field = method === 'threads' ? 'reviewThreads' : 'reviewRequests';
    const api = new API({ repository: 'a/b', token: 'test' });
    const cursors = ['a', 'b', 'a'];
    api.request = async () => ({ data: { data: { repository: { pullRequest: { [field]: {
      nodes: [], pageInfo: { hasNextPage: true, endCursor: cursors.shift() },
    } } } } } });
    await assert.rejects(() => api[method](1), /Invalid review-(?:thread|request) cursor/);
    assert.equal(cursors.length, 0);
  }
});
test('GraphQL errors, unknown requested reviewers and incomplete pagination metadata fail closed', async () => {
  for (const method of ['threads', 'reviewRequests']) {
    const field = method === 'threads' ? 'reviewThreads' : 'reviewRequests';
    for (const payload of [{ errors: [{ message: 'unavailable' }] }, { data: { repository: { pullRequest: {
      [field]: { nodes: [], pageInfo: {} },
    } } } }]) {
      const api = new API({ repository: 'a/b', token: 'test' });
      api.request = async () => ({ data: payload });
      await assert.rejects(() => api[method](1), /query failed|Missing or invalid/);
    }
  }
  for (const reviewer of [null, { __typename: 'Bot' }, { __typename: 'Unknown' }]) {
    const api = new API({ repository: 'a/b', token: 'test' });
    api.request = async () => ({ data: { data: { repository: { pullRequest: { reviewRequests: {
      nodes: [{ requestedReviewer: reviewer }], pageInfo: { hasNextPage: false },
    } } } } } });
    await assert.rejects(() => api.reviewRequests(1), /Unknown requested reviewer/);
  }
});
test('an oversized review thread is blocked instead of truncating inline findings', async () => {
  const api = new API({ repository: 'a/b', token: 'test' });
  api.request = async () => ({ data: { data: { repository: { pullRequest: { reviewThreads: {
    nodes: [{ isResolved: true, comments: { nodes: [], pageInfo: { hasNextPage: true } } }],
    pageInfo: { hasNextPage: false },
  } } } } } });
  await assert.rejects(() => api.threads(1), /exceeds 100 comments/);
});
test('readiness query rejects partial/error responses instead of assuming checks passed', async () => {
  for (const payload of [{ errors: [{ message: 'unavailable' }] }, { data: { repository: { pullRequest: {
    headRefOid: head, baseRefOid: 'base',
  } } } }, { data: { repository: { pullRequest: null } } }]) {
    const api = new API({ repository: 'a/b', token: 'test' });
    api.request = async () => ({ data: payload });
    await assert.rejects(() => api.readiness(1), /Missing or failed PR readiness/);
  }
});
test('head race fails closed after full eligibility evaluation', async () => {
  let fetchPR = 0;
  const pr = { state: 'open', draft: false, head: { sha: head }, base: { sha: 'base' }, changed_files: 1 };
  const file = { filename: 'src/modules/a/App/MainWindow.xaml', status: 'modified' };
  const api = {
    repository: 'a/b',
    request: async route => {
      if (route.endsWith('/pulls/1')) return { data: ++fetchPR === 1 ? pr : { ...pr, head: { sha: 'moved' } } };
      if (route.includes('/git/trees/')) return { data: { tree } };
      return { data: { default_branch: 'main' } };
    },
    pages: async route => route.endsWith('/reviews') ? [clean] : route.endsWith('/files') ? [file] : [],
    threads: async () => [], reviewRequests: async () => [],
    readiness: async () => ({ headRefOid: pr.head.sha, baseRefOid: pr.base.sha, mergeStateStatus: 'CLEAN' }),
  };
  assert.equal((await evaluate(api, 1, { root: __dirname, checkReuse: false })).reason, 'head-or-base-moved');
});
test('pending review appearing during eligibility evaluation blocks', async () => {
  let reviewReads = 0;
  const pr = { state: 'open', draft: false, head: { sha: head }, base: { sha: 'base' }, changed_files: 1 };
  const api = {
    repository: 'a/b',
    request: async route => route.endsWith('/pulls/1') ? { data: pr } :
      route.includes('/git/trees/') ? { data: { tree } } : { data: { default_branch: 'main' } },
    pages: async route => route.endsWith('/reviews') ?
      (++reviewReads === 1 ? [clean] : [clean, { id: 11, state: 'PENDING' }]) :
      route.endsWith('/files') ? [{ filename: 'src/modules/a/App/MainWindow.xaml', status: 'modified' }] : [],
    threads: async () => [], reviewRequests: async () => [],
    readiness: async () => ({ headRefOid: pr.head.sha, baseRefOid: pr.base.sha, mergeStateStatus: 'CLEAN' }),
  };
  assert.equal((await evaluate(api, 1, { root: __dirname, checkReuse: false })).reason, 'review-state-moved');
});
test('observer fallback associates fork head or test-merge SHA using trusted metadata', async () => {
  const api = { repository: 'a/b', pages: async () => [
    { number: 1, state: 'open', head: { sha: head }, base: { repo: { full_name: 'a/b' } } },
    { number: 2, state: 'open', head: { sha: 'other' }, merge_commit_sha: head, base: { repo: { full_name: 'a/b' } } },
    { number: 3, state: 'closed', head: { sha: head }, base: { repo: { full_name: 'a/b' } } },
  ] };
  assert.deepEqual(await candidates(api, { workflow_run: { name: 'UI review state changed', status: 'completed',
    repository: { full_name: 'a/b' }, head_sha: head } }, 'workflow_run'), [{ pr: 1, head }, { pr: 2, head: 'other' }]);
});
test('manual controller dispatch never accepts arbitrary PR paths', async () => {
  await assert.rejects(() => candidates({}, { inputs: { pr: '1;curl example' } }, 'workflow_dispatch'), /Invalid/);
});
for (const crossModule of [false, true]) {
  test(`producer-to-worker rename scope validates (${crossModule ? 'cross-module' : 'same-project'})`, async () => {
    const { validateGate } = await import('./windows/contracts.mjs');
    const base = 'b'.repeat(40);
    const old = 'src/modules/a/App/Old.xaml';
    const next = crossModule ? 'src/modules/b/App/New.xaml' : 'src/modules/a/App/New.xaml';
    const catalogue = [...tree, { path: old, sha: 'old-ui' },
      ...(crossModule ? tree.map(f => ({ ...f, path: f.path.replace('/a/', '/b/') })) : [])];
    const headTree = [...catalogue.filter(f => f.path !== old), { path: next, sha: 'new-ui' }];
    const pr = { state: 'open', draft: false, head: { sha: head }, base: { sha: base }, changed_files: 1 };
    const file = { filename: next, previous_filename: old, status: 'renamed' };
    const api = { repository: 'a/b',
      request: async route => route.endsWith('/pulls/1') ? { data: pr } :
        route.includes(`/git/trees/${base}`) ? { data: { tree: catalogue } } :
          route.includes('/git/trees/') ? { data: { tree: headTree } } : { data: { default_branch: 'main' } },
      pages: async route => route.endsWith('/reviews') ? [clean] : route.endsWith('/files') ? [file] : [],
      threads: async () => [], reviewRequests: async () => [],
      readiness: async () => ({ headRefOid: pr.head.sha, baseRefOid: pr.base.sha, mergeStateStatus: 'CLEAN' }),
    };
    const gate = await evaluate(api, 1, { root: __dirname, checkReuse: false });
    assert.equal(gate.eligible, true);
    assert.deepEqual(gate.directPaths, [old, next].sort());
    assert.doesNotThrow(() => validateGate(gate));
    assert.equal(gate.targets.length, crossModule ? 2 : 1);
  });
}
